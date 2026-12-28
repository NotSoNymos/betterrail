import { useDroppable } from "@dnd-kit/core";
import { RiArrowDownSLine, RiArrowRightSLine, RiCheckLine } from "@remixicon/react";
import { useT } from "@thinkrail/locales/react";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@thinkrail/ui/context-menu";
import {
	createContext,
	type Dispatch,
	type ReactNode,
	type SetStateAction,
	useContext,
} from "react";
import { toggleChatMute, useChatMuted } from "../../lib";
import type { LayoutTab } from "./types";

export const tones = [
	[
		"before:bg-series-1 before:pointer-events-none before:absolute before:inset-0 before:opacity-20",
		"bg-series-1",
		"r8.blue",
	],
	[
		"before:bg-series-3 before:pointer-events-none before:absolute before:inset-0 before:opacity-20",
		"bg-series-3",
		"r8.violet",
	],
	[
		"before:bg-series-7 before:pointer-events-none before:absolute before:inset-0 before:opacity-20",
		"bg-series-7",
		"r8.green",
	],
	[
		"before:bg-series-4 before:pointer-events-none before:absolute before:inset-0 before:opacity-20",
		"bg-series-4",
		"r8.gold",
	],
	[
		"before:bg-series-6 before:pointer-events-none before:absolute before:inset-0 before:opacity-20",
		"bg-series-6",
		"r8.pink",
	],
	[
		"before:bg-series-5 before:pointer-events-none before:absolute before:inset-0 before:opacity-20",
		"bg-series-5",
		"r8.cyan",
	],
] as const;
export type ChatCluster = {
	id: string;
	title: string;
	color: number;
	folded: boolean;
	members: string[];
};
export const ChatGroups = createContext<{
	groups: ChatCluster[];
	attention: (ids: string[]) => ReactNode;
	setGroups: Dispatch<SetStateAction<ChatCluster[]>>;
	edit: (sessionId: string, group?: ChatCluster) => void;
} | null>(null);

export function orderChats(tabs: LayoutTab[], groups: ChatCluster[], active: string | undefined) {
	const rows = tabs.map((tab, index) => ({
		tab,
		index,
		group: tab.kind === "chat" ? groups.find((g) => g.members.includes(tab.sessionId)) : undefined,
	}));
	const seen = new Set<string>();
	return rows
		.flatMap((row) => {
			const group = row.group;
			if (!group) return [{ ...row, header: false, count: 0 }];
			if (seen.has(group.id)) return [];
			seen.add(group.id);
			const members = rows.filter((r) => r.group === group);
			return members.map((r, i) => ({ ...r, header: i === 0, count: members.length }));
		})
		.map((row) => ({ ...row, hidden: !!row.group?.folded && row.tab.id !== active }));
}

export function assignChat(groups: ChatCluster[], sessionId: string, id: string | null) {
	if (id !== null && !groups.some((g) => g.id === id)) return groups;
	return groups
		.map((g) =>
			g.id === id
				? { ...g, folded: false, members: [...new Set([...g.members, sessionId])] }
				: { ...g, members: g.members.filter((m) => m !== sessionId) },
		)
		.filter((g) => g.members.length);
}
export function GroupActions({ sessionId }: { sessionId: string }) {
	const state = useContext(ChatGroups);
	const muted = useChatMuted(sessionId);
	const t = useT();
	if (!state) return null;
	const { groups, setGroups, edit } = state;
	const assign = (id: string | null) => setGroups((prev) => assignChat(prev, sessionId, id));
	return (
		<>
			<ContextMenuItem onSelect={() => toggleChatMute(sessionId)}>
				{muted ? t("r94.unmute") : t("r94.mute")}
			</ContextMenuItem>
			<ContextMenuSeparator />
			<ContextMenuItem onSelect={() => edit(sessionId)}>{t("r8.new")}</ContextMenuItem>
			{groups.map((g) =>
				g.members.includes(sessionId) ? (
					<ContextMenuItem key={g.id} onSelect={() => assign(null)}>
						{t("r8.remove")} · {g.title}
					</ContextMenuItem>
				) : (
					<ContextMenuItem key={g.id} onSelect={() => assign(g.id)}>
						<span className={`size-8 rounded-full ${tones[g.color]?.[1]}`} />
						{t("r8.add")} · {g.title}
					</ContextMenuItem>
				),
			)}
			<ContextMenuSeparator />
		</>
	);
}

export function GroupChip({
	group,
	count,
	hiddenIds,
	strip,
	enabled,
}: {
	group: ChatCluster;
	count: number;
	hiddenIds: string[];
	strip: string;
	enabled: boolean;
}) {
	const { setNodeRef, isOver } = useDroppable({
		id: `chat-chip:${strip}:${group.id}`,
		disabled: !enabled,
		data: { cluster: { strip, groupId: group.id } },
	});
	const state = useContext(ChatGroups);
	const t = useT();
	if (!state) return null;
	const update = (patch: Partial<ChatCluster>) =>
		state.setGroups((prev) => prev.map((g) => (g.id === group.id ? { ...g, ...patch } : g)));
	const Arrow = group.folded ? RiArrowRightSLine : RiArrowDownSLine;
	return (
		<ContextMenu modal={false}>
			<ContextMenuTrigger asChild>
				<button
					type="button"
					aria-expanded={!group.folded}
					title={group.title}
					ref={setNodeRef}
					data-testid="chat-group"
					data-over={isOver || undefined}
					onClick={() => update({ folded: !group.folded })}
					className={`relative data-[over]:ring-2 data-[over]:ring-inset data-[over]:ring-primary flex shrink-0 items-center gap-4 px-8 text-text-default tr-text-metadata hover:bg-control-bg-hovered focus-visible:focus-ring-inset ${tones[group.color]?.[0]}`}
				>
					<span className={`size-8 rounded-full ${tones[group.color]?.[1]}`} />
					<span className="max-w-128 truncate">{group.title}</span>
					<span className="text-text-muted tabular-nums">{count}</span>
					{group.folded ? state.attention(hiddenIds) : null}
					<Arrow className="size-14" />
				</button>
			</ContextMenuTrigger>
			<ContextMenuContent>
				<ContextMenuItem onSelect={() => state.edit(group.members[0] ?? "", group)}>
					{t("r8.rename")}
				</ContextMenuItem>
				<ContextMenuSeparator />
				{tones.map(([_, dot, key], color) => (
					<ContextMenuItem key={key} onSelect={() => update({ color })}>
						<span className={`size-8 rounded-full ${dot}`} />
						{t(key)}
						{color === group.color ? <RiCheckLine className="ml-auto size-14" /> : null}
					</ContextMenuItem>
				))}
				<ContextMenuSeparator />
				<ContextMenuItem
					onSelect={() => state.setGroups((prev) => prev.filter((g) => g.id !== group.id))}
				>
					{t("r8.dissolve")}
				</ContextMenuItem>
			</ContextMenuContent>
		</ContextMenu>
	);
}

export function UngroupTarget({ strip }: { strip: string }) {
	const t = useT();
	const { setNodeRef, isOver } = useDroppable({
		id: `chat-remove:${strip}`,
		data: { cluster: { strip, groupId: null } },
	});
	return (
		<div
			ref={setNodeRef}
			data-testid="chat-ungroup"
			data-over={isOver || undefined}
			className="flex shrink-0 items-center rounded-sm border border-border-default border-dashed px-8 text-text-muted tr-text-metadata data-[over]:bg-primary-subtle data-[over]:text-primary"
		>
			{t("r8.other")}
		</div>
	);
}
