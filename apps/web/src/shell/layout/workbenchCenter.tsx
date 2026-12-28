import { RiChatNewLine as MessageSquarePlus, RiCloseLine as X } from "@remixicon/react";
import { useT } from "@thinkrail/locales/react";
import { IconButton } from "@thinkrail/ui/button";
import {
	type ImperativePanelGroupHandle,
	ResizableHandle,
	ResizablePanel,
	ResizablePanelGroup,
} from "@thinkrail/ui/resizable";
import {
	Activity,
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import { type LayoutAttention, PageRetention, readLayoutSelection, tupleKey } from "../../lib";
import {
	canPlaceLayoutTab,
	collectCenterGroups,
	isLayoutUnavailable,
	LAYOUT_LIMITS,
	type LayoutGroupLocation,
	removeLayoutGroup,
	resizeCenterSplit,
} from "./model";
import { centerSplitGeometry } from "./tabActions";
import type { LayoutCenterGroup, LayoutCenterNode, LayoutCenterSplit } from "./types";
import type { SharedGroupProps, TabSelectOptions, WorkbenchProps } from "./workbenchShared";
import {
	CenterSplitTarget,
	GroupTabBody,
	groupDomId,
	groupPanelId,
	tabDomId,
	useCommittedSizes,
	useElementSize,
	useEnforcedLayout,
} from "./workbenchShared";
import { TabStrip } from "./workbenchTabs";

function createPageContainer() {
	if (typeof document === "undefined") return null;
	const node = document.createElement("div");
	node.className = "h-full min-h-0";
	return node;
}

function WarmPage({
	active,
	cache,
	children,
}: {
	active: boolean;
	cache: boolean;
	children: ReactNode;
}) {
	const [retain, setRetain] = useState(true);
	const [container] = useState(createPageContainer);
	const attach = useCallback(
		(slot: HTMLDivElement | null) => {
			if (!container || !slot) return;
			slot.appendChild(container);
		},
		[container],
	);
	useLayoutEffect(() => {
		if (!active) container?.remove();
	}, [active, container]);
	if (!container) return active ? children : null;
	return (
		<>
			<div className="contents" ref={active ? attach : undefined} />
			{(active || (cache && retain)) &&
				createPortal(
					<PageRetention.Provider value={setRetain}>
						<Activity mode={active ? "visible" : "hidden"}>{children}</Activity>
					</PageRetention.Provider>,
					container,
				)}
		</>
	);
}

export const CenterGroupView = memo(function CenterGroupView({
	group,
	selectedId,
	onNewChat,
	renderEmptyCenter,
	renderCenterActions,
	...shared
}: SharedGroupProps & {
	group: LayoutCenterGroup;
	selectedId: string | undefined;
	onNewChat: WorkbenchProps["onNewChat"];
	renderEmptyCenter: WorkbenchProps["renderEmptyCenter"];
	renderCenterActions: WorkbenchProps["renderCenterActions"];
}) {
	const t = useT();
	const location: LayoutGroupLocation = { area: "center", groupId: group.id };
	const [sizeRef, size] = useElementSize();
	const splitGeometry = centerSplitGeometry(size);
	const selected = group.tabs.find((tab) => tab.id === selectedId) ?? group.tabs[0];
	const [recent, setRecent] = useState<string[]>([]);
	const current =
		selected?.kind === "chat" || selected?.kind === "document" ? selected.id : undefined;
	const warm = recent.filter((id) => id !== current && group.tabs.some((tab) => tab.id === id));
	const visibleIds = current ? [current, ...warm.slice(0, 3)] : warm.slice(0, 4);
	useEffect(() => {
		setRecent((prev) => {
			const next = prev.filter((id) => id !== current && group.tabs.some((tab) => tab.id === id));
			if (current) next.unshift(current);
			next.length = Math.min(next.length, 4);
			return next.length === prev.length && next.every((id, i) => prev[i] === id) ? prev : next;
		});
	}, [current, group.tabs]);
	const groupRemoval = removeLayoutGroup(t, shared.document, location);
	const applySelect = (tabId: string, options?: TabSelectOptions) => {
		shared.onSelectTab(location, tabId, { center: true, ...options });
	};
	return (
		<section
			ref={sizeRef}
			id={groupDomId(location)}
			data-testid="center-group"
			data-group-id={group.id}
			data-region={group.id}
			data-region-kind="center"
			tabIndex={-1}
			aria-label={
				group.tabs.length === 0 ? t("workbench.center.emptyGroup") : t("workbench.center.group")
			}
			className="relative flex h-full min-h-0 min-w-0 flex-col bg-container-content-bg outline-none"
			onFocusCapture={() => {
				if (selected) shared.onFocusGroup(location, selected.id);
			}}
		>
			<TabStrip
				document={shared.document}
				readAttention={shared.readAttention}
				selectionEpochRef={shared.selectionEpochRef}
				location={location}
				tabs={group.tabs}
				selectedId={selected?.id}
				previewId={group.previewTabId}
				maxSideGroups={shared.maxSideGroups}
				maxBottomGroups={shared.maxBottomGroups}
				draggingTab={shared.draggingTab}
				splitGeometry={splitGeometry}
				onSelect={applySelect}
				onClose={shared.onClose}
				onApply={shared.onApply}
				onFocusAdjacentGroup={shared.onFocusAdjacentGroup}
				onHideSide={shared.onHideSide}
				onRevealTool={shared.onRevealTool}
				onRenameChat={shared.onRenameChat}
				registerChatRename={shared.registerChatRename}
				{...(shared.chatFirstPrompts ? { chatFirstPrompts: shared.chatFirstPrompts } : {})}
				{...(shared.chatActions ? { chatActions: shared.chatActions } : {})}
				{...(shared.fileReveal ? { fileReveal: shared.fileReveal } : {})}
				canFocusAdjacentGroup={shared.canFocusAdjacentGroup}
				renderTabAdornment={shared.renderTabAdornment}
				worktreePath={shared.worktreePath}
				trailing={
					<>
						{renderCenterActions(group.id)}
						{group.tabs.length === 0 ? (
							<IconButton
								variant="ghost"
								size="m"
								icon={X}
								label={t("workbench.group.remove")}
								tooltip={
									isLayoutUnavailable(groupRemoval)
										? groupRemoval.reason
										: t("workbench.group.remove")
								}
								data-testid="remove-layout-group"
								wrapTrigger
								disabled={isLayoutUnavailable(groupRemoval)}
								onClick={() => {
									if (!isLayoutUnavailable(groupRemoval)) shared.onApply(groupRemoval);
								}}
								className="shrink-0 self-center"
							/>
						) : null}
						<IconButton
							variant="ghost"
							size="m"
							icon={MessageSquarePlus}
							label={t("workbench.center.newChat")}
							data-testid="new-chat"
							onClick={() => onNewChat(group.id)}
							className="shrink-0 self-center"
						/>
					</>
				}
			/>
			<div
				id={groupPanelId(location)}
				data-testid="editor-pane"
				role="tabpanel"
				aria-labelledby={selected ? tabDomId(location, selected.id) : undefined}
				className="relative min-h-0 flex-1 overflow-hidden"
			>
				{group.tabs
					.filter((tab) => visibleIds.includes(tab.id))
					.map((tab) => (
						<WarmPage key={tab.id} cache={!!current} active={tab.id === selected?.id}>
							<GroupTabBody
								tab={tab}
								renderTabBody={shared.renderTabBody}
								renderToolBody={shared.renderToolBody}
							/>
						</WarmPage>
					))}
				{selected && !current ? (
					<GroupTabBody
						key={selected.id}
						tab={selected}
						renderTabBody={shared.renderTabBody}
						renderToolBody={shared.renderToolBody}
					/>
				) : null}
				{!selected ? renderEmptyCenter(group.id) : null}
			</div>
			{shared.draggingTab &&
			canPlaceLayoutTab(shared.draggingTab, "center") &&
			collectCenterGroups(shared.document.center).length < LAYOUT_LIMITS.maxCenterGroups ? (
				<div className="pointer-events-none absolute inset-0 z-30">
					{splitGeometry.horizontal ? (
						<>
							<CenterSplitTarget
								groupId={group.id}
								direction="left"
								label={t("workbench.center.splitLeft")}
								edgeClassName="inset-y-1/4 left-4 w-1/5"
								halfClassName="inset-y-0 left-0 w-1/2"
							/>
							<CenterSplitTarget
								groupId={group.id}
								direction="right"
								label={t("workbench.center.splitRight")}
								edgeClassName="inset-y-1/4 right-4 w-1/5"
								halfClassName="inset-y-0 right-0 w-1/2"
							/>
						</>
					) : null}
					{splitGeometry.vertical ? (
						<>
							<CenterSplitTarget
								groupId={group.id}
								direction="up"
								label={t("workbench.center.splitUp")}
								edgeClassName="inset-x-1/4 top-32 h-1/5"
								halfClassName="inset-x-0 top-0 h-1/2"
							/>
							<CenterSplitTarget
								groupId={group.id}
								direction="down"
								label={t("workbench.center.splitDown")}
								edgeClassName="inset-x-1/4 bottom-4 h-1/5"
								halfClassName="inset-x-0 bottom-0 h-1/2"
							/>
						</>
					) : null}
				</div>
			) : null}
		</section>
	);
});
CenterGroupView.displayName = "CenterGroupView";

export type CenterNodeProps = SharedGroupProps & {
	node: LayoutCenterNode;
	attention: LayoutAttention;
	projectionEpoch: number;
	onCommit: WorkbenchProps["onCommit"];
	onNewChat: WorkbenchProps["onNewChat"];
	renderEmptyCenter: WorkbenchProps["renderEmptyCenter"];
	renderCenterActions: WorkbenchProps["renderCenterActions"];
};

export const CenterNodeView = memo(function CenterNodeView({
	node,
	attention,
	projectionEpoch,
	onCommit,
	onNewChat,
	...shared
}: CenterNodeProps) {
	return node.kind === "group" ? (
		<CenterGroupView
			key={tupleKey("center-node", node.id)}
			group={node}
			selectedId={readLayoutSelection(attention, node.id)}
			onNewChat={onNewChat}
			{...shared}
		/>
	) : (
		<CenterSplitView
			key={tupleKey("center-node", node.id)}
			node={node}
			attention={attention}
			projectionEpoch={projectionEpoch}
			onCommit={onCommit}
			onNewChat={onNewChat}
			{...shared}
		/>
	);
});
CenterNodeView.displayName = "CenterNodeView";

export const CenterSplitView = memo(function CenterSplitView({
	node,
	attention,
	projectionEpoch,
	onCommit,
	onNewChat,
	...shared
}: Omit<CenterNodeProps, "node"> & { node: LayoutCenterSplit }) {
	const [sizeRef, size] = useElementSize();
	const weights = useMemo(() => node.weights.map((weight) => weight * 100), [node.weights]);
	const groupRef = useRef<ImperativePanelGroupHandle>(null);
	useEnforcedLayout(groupRef, weights, null);
	const resize = useCommittedSizes(
		weights,
		tupleKey(shared.workspaceId, String(projectionEpoch)),
		groupRef,
		(sizes) => {
			const next = resizeCenterSplit(shared.document, node.id, [sizes[0] ?? 50, sizes[1] ?? 50]);
			if (next !== shared.document) onCommit(next);
		},
		shared.onGestureCanceled,
	);
	const dimension = node.direction === "horizontal" ? size.width : size.height;
	const minimumPixels =
		node.direction === "horizontal" ? LAYOUT_LIMITS.minCenterWidth : LAYOUT_LIMITS.minCenterHeight;
	const minimumPercent = dimension >= minimumPixels * 2 ? (minimumPixels / dimension) * 100 : 4;
	return (
		<div ref={sizeRef} className="h-full min-h-0 min-w-0 overflow-hidden">
			<ResizablePanelGroup
				ref={groupRef}
				direction={node.direction}
				onLayout={resize.onLayout}
				className="min-h-0 min-w-0"
			>
				<ResizablePanel
					id={tupleKey("center-split-panel", node.id, "0")}
					order={1}
					defaultSize={weights[0]}
					minSize={minimumPercent}
				>
					<CenterNodeView
						node={node.children[0]}
						attention={attention}
						projectionEpoch={projectionEpoch}
						onCommit={onCommit}
						onNewChat={onNewChat}
						{...shared}
					/>
				</ResizablePanel>
				<ResizableHandle
					direction={node.direction}
					data-testid="center-split-resize"
					disabled={dimension < minimumPixels * 2}
					onDragging={resize.onDragging}
					onKeyDownCapture={resize.onKeyboard}
					onKeyUpCapture={resize.onKeyboardEnd}
				/>
				<ResizablePanel
					id={tupleKey("center-split-panel", node.id, "1")}
					order={2}
					defaultSize={weights[1]}
					minSize={minimumPercent}
				>
					<CenterNodeView
						node={node.children[1]}
						attention={attention}
						projectionEpoch={projectionEpoch}
						onCommit={onCommit}
						onNewChat={onNewChat}
						{...shared}
					/>
				</ResizablePanel>
			</ResizablePanelGroup>
		</div>
	);
});
CenterSplitView.displayName = "CenterSplitView";
