import { RiChat3Line } from "@remixicon/react";
import { useT } from "@thinkrail/locales/react";
import { Button, IconButton } from "@thinkrail/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@thinkrail/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@thinkrail/ui/popover";
import { type ReactNode, useContext, useEffect, useState } from "react";
import { useMutedMask } from "../lib";
import { selectSessionState, selectWorkspaceById, useAppStore } from "../store";
import { useDesktopTabs } from "./desktopTabs";
import { type ChatCluster, ChatGroups, tones } from "./layout";

const storageKey = "betterrail.chatGroups.v1";
function restore(): ChatCluster[] {
	try {
		const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
		if (!Array.isArray(saved)) return [];
		return saved.filter(
			(g) =>
				g &&
				typeof g.id === "string" &&
				typeof g.title === "string" &&
				typeof g.folded === "boolean" &&
				Number.isInteger(g.color) &&
				tones[g.color] &&
				Array.isArray(g.members) &&
				g.members.every((m: unknown) => typeof m === "string"),
		);
	} catch {
		return [];
	}
}

function GroupAttention({ workspaceId, ids }: { workspaceId: string; ids: string[] }) {
	const t = useT();
	const mask = useMutedMask(ids);
	const inputs = useAppStore(
		(state) =>
			ids.filter(
				(id, i) =>
					mask[i] !== "1" && selectSessionState(state, workspaceId, id)?.needsInput != null,
			).length,
	);
	const done = useAppStore(
		(state) =>
			ids.filter((id, i) => {
				if (mask[i] === "1") return false;
				const session = selectSessionState(state, workspaceId, id);
				return session?.completionUnread && session.needsInput === null;
			}).length,
	);
	return (
		<>
			{inputs > 0 ? (
				<span
					role="status"
					data-testid="group-input"
					title={t("r94.input")}
					aria-label={`${t("r94.input")} ${inputs}`}
					className="relative rounded-full bg-feedback-info px-4 text-text-on-primary tr-text-label-pill tabular-nums"
				>
					{inputs}
				</span>
			) : null}
			{done > 0 ? (
				<span
					role="status"
					data-testid="group-attention"
					title={t("r94.attention")}
					aria-label={`${t("r94.attention")} ${done}`}
					className="relative rounded-full bg-primary px-4 text-text-on-primary tr-text-label-pill tabular-nums"
				>
					{done}
				</span>
			) : null}
		</>
	);
}
export function ChatGroupProvider({
	children,
	workspaceId,
}: {
	children: ReactNode;
	workspaceId: string;
}) {
	const t = useT();
	const [groups, setGroups] = useState(restore);
	useDesktopTabs(groups, setGroups);
	const [draft, setDraft] = useState<ChatCluster | null>(null);
	useEffect(() => {
		try {
			localStorage.setItem(storageKey, JSON.stringify(groups));
		} catch {
			return;
		}
	}, [groups]);
	const edit = (sessionId: string, group?: ChatCluster) =>
		setDraft(
			group ?? {
				id: crypto.randomUUID(),
				title: "",
				color: groups.length % tones.length,
				folded: false,
				members: [sessionId],
			},
		);
	return (
		<ChatGroups.Provider
			value={{
				groups,
				setGroups,
				edit,
				attention: (ids) => <GroupAttention workspaceId={workspaceId} ids={ids} />,
			}}
		>
			{children}
			{draft ? (
				<Dialog
					open
					onOpenChange={(open) => {
						if (!open) setDraft(null);
					}}
				>
					<DialogContent aria-describedby={undefined}>
						<DialogTitle>{t("r8.name")}</DialogTitle>
						<form
							className="flex flex-col gap-12"
							onSubmit={(event) => {
								event.preventDefault();
								const title = draft.title.trim();
								if (!title) return;
								setGroups((prev) =>
									prev.some((g) => g.id === draft.id)
										? prev.map((g) => (g.id === draft.id ? { ...g, title } : g))
										: [
												...prev
													.map((g) => ({
														...g,
														members: g.members.filter((m) => !draft.members.includes(m)),
													}))
													.filter((g) => g.members.length),
												{ ...draft, title },
											],
								);
								setDraft(null);
							}}
						>
							<input
								aria-label={t("r8.name")}
								className="rounded-sm border border-border-default bg-container-workspace-bg p-8 text-text-default"
								maxLength={48}
								required
								value={draft.title}
								onChange={(event) => setDraft({ ...draft, title: event.target.value })}
							/>
							<Button type="submit" disabled={!draft.title.trim()}>
								{t("common.save")}
							</Button>
						</form>
					</DialogContent>
				</Dialog>
			) : null}
		</ChatGroups.Provider>
	);
}

export function ChatNavigator() {
	const t = useT();
	const [open, setOpen] = useState(false);
	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				<IconButton
					variant="ghost"
					size="m"
					icon={RiChat3Line}
					label={t("r8.chats")}
					wrapTrigger
					data-testid="chat-switcher"
					className="shrink-0 self-center"
				/>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				className="flex max-h-[min(60vh,var(--radix-popover-content-available-height))] w-[min(22rem,92vw)] flex-col gap-8 p-8"
			>
				<ChatList close={() => setOpen(false)} />
			</PopoverContent>
		</Popover>
	);
}

function ChatList({ close }: { close: () => void }) {
	const t = useT();
	const [query, setQuery] = useState("");
	const groups = useContext(ChatGroups)?.groups ?? [];
	const tabs = useAppStore((s) => s.tabsByWorkspace);
	const workspaces = useAppStore((s) => s.workspaces);
	const current = useAppStore((s) =>
		s.activeWorkspaceId ? s.activeTabByWorkspace[s.activeWorkspaceId] : null,
	);
	const all = Object.values(tabs)
		.flat()
		.filter((tab) => tab.kind === "chat");
	const rows = [...groups, undefined]
		.map((group) => ({
			group,
			chats: all.filter((tab) => {
				const owner = groups.find((g) => g.members.includes(tab.sessionId));
				return (
					owner === group &&
					`${tab.name} ${owner?.title ?? ""}`.toLowerCase().includes(query.trim().toLowerCase())
				);
			}),
		}))
		.filter((row) => row.chats.length);
	return (
		<>
			<input
				className="rounded-sm border border-border-default bg-container-workspace-bg p-8 text-text-default"
				type="search"
				aria-label={t("r8.search")}
				placeholder={t("r8.search")}
				value={query}
				onChange={(event) => setQuery(event.target.value)}
			/>
			<div className="min-h-0 overflow-y-auto">
				{rows.length === 0 ? t("r8.empty") : null}
				{rows.map(({ group, chats }) => (
					<section key={group?.id ?? "other"}>
						<h3 className="flex items-center gap-8 px-8 py-4 text-text-muted tr-text-metadata">
							{group ? <span className={`size-8 rounded-full ${tones[group.color]?.[1]}`} /> : null}
							{group?.title ?? t("r8.other")}
						</h3>
						{chats.map((tab) => {
							const ws = Object.values(workspaces)
								.flat()
								.find((item) => item.id === tab.workspaceId);
							return (
								<button
									type="button"
									className="flex w-full items-center gap-8 rounded-sm p-8 text-left hover:bg-control-bg-hovered aria-current:bg-control-bg-selected"
									aria-current={current === tab.id}
									key={tab.sessionId}
									onClick={() => {
										const state = useAppStore.getState();
										const workspace = selectWorkspaceById(state, tab.workspaceId);
										if (!workspace) return;
										if (state.activeWorkspaceId !== workspace.id)
											state.activateWorkspace(workspace);
										if (useAppStore.getState().activeWorkspaceId === workspace.id)
											state.setActiveTab(tab.id);
										close();
									}}
								>
									<span className="min-w-0 flex-1 truncate">
										{tab.name || tab.sessionId.slice(-8)}
									</span>
									<span className="max-w-96 truncate text-text-muted tr-text-metadata">
										{ws?.worktreePath.split("/").at(-1)}
									</span>
								</button>
							);
						})}
					</section>
				))}
			</div>
		</>
	);
}
