import { type Dispatch, type SetStateAction, useEffect, useRef } from "react";
import { chatTabId, useAppStore } from "../store";
import {
	type ChatCluster,
	closeLayoutTab,
	collectAllGroups,
	moveTabToGroup,
	openCenterTab,
	primaryCenterGroupId,
	type WorkspaceLayoutDocument,
} from "./layout";
import { commitWorkspaceLayout, ensureWorkspaceLayoutState } from "./layoutState";

type Edit = {
	id: string;
	revision: string;
	workspaceId: string;
	sessionId: string;
	op: string;
	target?: string;
	title?: string;
	color?: number;
	folded?: boolean;
};

export function snapshot(docs: Record<string, WorkspaceLayoutDocument>, groups: ChatCluster[]) {
	const byId = new Map<string, Omit<ChatCluster, "members">>();
	for (const { members, id, title, color, folded } of groups) {
		const group = { id, title: title.slice(0, 100), color, folded };
		for (const key of members) if (!byId.has(key)) byId.set(key, group);
	}
	return Object.entries(docs).flatMap(([workspaceId, doc]) =>
		collectAllGroups(doc).flatMap(({ tabs }) => {
			const blocks = new Map<string, string[]>();
			for (const tab of tabs)
				if (tab.kind === "chat") {
					const group = byId.get(tab.sessionId);
					const key = group ? `g${group.id}` : `t${tab.sessionId}`;
					const block = blocks.get(key) ?? [];
					block.push(tab.sessionId);
					blocks.set(key, block);
				}
			return [...blocks.values()]
				.flat()
				.map((sessionId) => ({ workspaceId, sessionId, group: byId.get(sessionId) }));
		}),
	);
}

export function changeGroups(groups: ChatCluster[], edit: Edit) {
	const { sessionId, op, title, color, folded, target } = edit;
	const current = groups.find((g) => g.members.includes(sessionId));
	if (op === "fold" || op === "edit") {
		if (!current) throw new Error();
		return groups.map((g) =>
			g !== current
				? g
				: op === "fold"
					? { ...g, folded: !!folded }
					: { ...g, title: title ?? g.title, color: color ?? g.color },
		);
	}
	const dest = groups.find((g) => g.id === target);
	if (op === "join" && !dest) throw new Error();
	const next = groups
		.map((g) =>
			g === dest && op === "join"
				? { ...g, members: [...new Set([...g.members, sessionId])], folded: false }
				: { ...g, members: g.members.filter((id) => id !== sessionId) },
		)
		.filter((g) => g.members.length > 0);
	if (op === "create" && title)
		next.push({
			id: crypto.randomUUID(),
			title,
			color: color ?? 0,
			members: [sessionId],
			folded: false,
		});
	else if (op !== "join" && op !== "leave") throw new Error();
	return next;
}

export function changeTabs(doc: WorkspaceLayoutDocument, edit: Edit, groups: ChatCluster[]) {
	const { workspaceId, sessionId, op, target } = edit;
	const panes = collectAllGroups(doc);
	const tab = panes
		.flatMap((p) => p.tabs)
		.find((t) => t.kind === "chat" && t.sessionId === sessionId);
	if (op === "open") {
		if (tab) return doc;
		const opened = openCenterTab(
			doc,
			{ kind: "chat", sessionId, id: chatTabId(workspaceId, sessionId), name: edit.title ?? "" },
			primaryCenterGroupId(doc),
			"keep",
		);
		if ("reason" in opened) throw new Error();
		return opened.document;
	}
	if (!tab) throw new Error();
	if (op === "close") return closeLayoutTab(doc, tab.id).document;
	if (op === "blockBefore" || op === "blockAfter") {
		const owner = (id: string) => groups.find((g) => g.members.includes(id))?.id;
		const source = owner(sessionId);
		const destination = target ? owner(target) : undefined;
		for (const pane of panes) {
			if (!pane.tabs.includes(tab)) continue;
			const visible = pane.tabs.filter((t) => t.kind === "chat");
			const block = visible.filter((t) =>
				source ? owner(t.sessionId) === source : t.id === tab.id,
			);
			const ref = visible.filter((t) =>
				destination ? owner(t.sessionId) === destination : t.sessionId === target,
			);
			if (!ref.length || block.some((t) => ref.includes(t))) throw new Error();
			let next = doc;
			const anchor = op === "blockAfter" ? ref.at(-1) : ref[0];
			if (!anchor) throw new Error();
			for (const item of op === "blockAfter" ? block.reverse() : block) {
				const updated = collectAllGroups(next).find(
					(p) => p.location.groupId === pane.location.groupId,
				);
				if (!updated) throw new Error();
				const index = updated.tabs
					.filter((t) => t.id !== item.id)
					.findIndex((t) => t.id === anchor.id);
				if (index < 0) throw new Error();
				const pos = index + (op === "blockAfter" ? 1 : 0);
				if (updated.tabs[pos]?.id === item.id) continue;
				const moved = moveTabToGroup(next, item, pane.location, pos);
				if ("reason" in moved) throw new Error();
				next = moved.document;
			}
			return next;
		}
		throw new Error();
	}
	if (op !== "before" && op !== "after") throw new Error();
	for (const pane of panes) {
		const index = pane.tabs
			.filter((t) => t.id !== tab.id)
			.findIndex((t) => t.kind === "chat" && t.sessionId === target);
		if (index < 0) continue;
		const moved = moveTabToGroup(doc, tab, pane.location, index + (op === "after" ? 1 : 0));
		if ("reason" in moved) throw new Error();
		return moved.document;
	}
	throw new Error();
}

export function useDesktopTabs(
	groups: ChatCluster[],
	setGroups: Dispatch<SetStateAction<ChatCluster[]>>,
) {
	const ref = useRef(groups);
	const publish = useRef(() => {});
	useEffect(() => {
		ref.current = groups;
		publish.current();
	}, [groups]);
	useEffect(() => {
		if (
			location.protocol !== "http:" ||
			!["localhost", "127.0.0.1"].includes(location.hostname) ||
			window.top !== window ||
			typeof WebSocket === "undefined"
		)
			return;
		let stopped = false,
			last = "",
			revision = "",
			retry = 1000;
		let ws: WebSocket | undefined, timer: ReturnType<typeof setTimeout> | undefined;
		const encode = () =>
			JSON.stringify(snapshot(useAppStore.getState().layoutDocumentsByWorkspace, ref.current));
		const send = (ack?: string, ok = true) => {
			if (ws?.readyState !== WebSocket.OPEN || !useAppStore.getState().layoutStateReady) return;
			const body = encode();
			if (last === body && !ack) return;
			if (last !== body) revision = crypto.randomUUID();
			last = body;
			ws.send(JSON.stringify({ revision, rows: JSON.parse(body), ack, ok }));
		};
		publish.current = () => send();
		const unsubscribe = useAppStore.subscribe((s, old) => {
			if (
				s.layoutDocumentsByWorkspace !== old.layoutDocumentsByWorkspace ||
				s.layoutStateReady !== old.layoutStateReady
			)
				send();
		});
		const connect = () => {
			if (stopped) return;
			const socket = new WebSocket("ws://127.0.0.1:942/tabs");
			ws = socket;
			socket.onopen = () => {
				last = "";
				retry = 1000;
				send();
			};
			socket.onmessage = async (event) => {
				const edit: Edit = JSON.parse(event.data);
				const apply = async () => {
					if (edit.revision !== revision || !revision || last !== encode()) throw new Error();
					const { workspaceId, op } = edit;
					if (["open", "close", "before", "after", "blockBefore", "blockAfter"].includes(op)) {
						const doc = await ensureWorkspaceLayoutState(workspaceId);
						if (stopped || socket !== ws || edit.revision !== revision) throw new Error();
						const next = changeTabs(doc, edit, ref.current);
						await commitWorkspaceLayout(workspaceId, next, { baseDocument: doc });
						const state = useAppStore.getState();
						if (op === "close") {
							const cached = state.tabsByWorkspace[workspaceId]?.find(
								(t) => t.kind === "chat" && t.sessionId === edit.sessionId,
							);
							if (cached) state.closeTab(cached.id, false, false, workspaceId);
						} else if (op === "open") {
							const placed = collectAllGroups(next)
								.flatMap((p) => p.tabs)
								.find((t) => t.kind === "chat" && t.sessionId === edit.sessionId);
							if (placed)
								state.restorePlacedChatCache(workspaceId, placed.id, edit.sessionId, placed.name);
						}
					} else {
						const changed = changeGroups(ref.current, edit);
						ref.current = changed;
						setGroups(changed);
					}
				};
				await apply().then(
					() => send(edit.id),
					() => send(edit.id, false),
				);
			};
			socket.onclose = () => {
				if (!stopped) {
					timer = setTimeout(connect, retry);
					retry = Math.min(30000, retry * 2);
				}
			};
		};
		connect();
		return () => {
			stopped = true;
			clearTimeout(timer);
			unsubscribe();
			publish.current = () => {};
			ws?.close();
		};
	}, [setGroups]);
}
