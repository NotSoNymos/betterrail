import { RiChatVoiceLine, RiFullscreenExitLine, RiFullscreenLine } from "@remixicon/react";
import {
	INTERCOM_PROTOCOL_VERSION,
	type IntercomLine,
	type SessionEventPayload,
	WS_CHANNELS,
} from "@thinkrail/contracts";
import { useT } from "@thinkrail/locales/react";
import { IconButton } from "@thinkrail/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@thinkrail/ui/popover";
import { useEffect, useRef, useState } from "react";
import { selectChatName, useAppStore } from "../store";
import { getTransport } from "../transport";

type Props = { workspaceId: string; sessionId: string };

export function Intercom({ workspaceId, sessionId }: Props) {
	const t = useT();
	const supported = useAppStore((s) => (s.protocolVersion ?? 0) >= INTERCOM_PROTOCOL_VERSION);
	if (!supported) return null;
	return (
		<Popover>
			<PopoverTrigger asChild>
				<IconButton
					variant="ghost"
					size="m"
					wrapTrigger
					icon={RiChatVoiceLine}
					label={t("r8.intercom")}
					data-testid="intercom-open"
				/>
			</PopoverTrigger>
			<PopoverContent
				align="end"
				className="flex max-h-[min(75dvh,var(--radix-popover-content-available-height))] w-[min(29rem,92vw)] flex-col gap-8 overflow-hidden p-12"
			>
				<Conversation key={sessionId} workspaceId={workspaceId} sessionId={sessionId} />
			</PopoverContent>
		</Popover>
	);
}

function subscribeThread(
	workspaceId: string,
	sessionId: string,
	setLines: (rows: IntercomLine[]) => void,
	setFailed: (failed: boolean) => void,
) {
	let closed = false;
	let pending = false;
	let again = false;
	const read = async () => {
		if (closed) return;
		if (pending) {
			again = true;
			return;
		}
		pending = true;
		try {
			const result = await getTransport().request("session.intercom", { sessionId, workspaceId });
			if (!closed) {
				setLines(result);
				setFailed(false);
			}
		} catch {
			if (!closed) setFailed(true);
		} finally {
			pending = false;
			if (again && !closed) {
				again = false;
				void read();
			}
		}
	};
	const unsubscribe = getTransport().subscribe(WS_CHANNELS.piEvent, (payload) => {
		const event = payload as SessionEventPayload;
		if (event.sessionId !== sessionId) return;
		if (["tool_execution_end", "message_end", "agent_end"].includes(event.event.type)) void read();
	});
	void read();
	const timer = setInterval(() => {
		if (!document.hidden) void read();
	}, 8000);
	return () => {
		closed = true;
		unsubscribe();
		clearInterval(timer);
	};
}

function Conversation({ workspaceId, sessionId }: Props) {
	const t = useT();
	const self = useAppStore((s) => selectChatName(s, workspaceId, sessionId)) || sessionId.slice(-8);
	const generation = useAppStore((s) => s.connectionGeneration);
	const [lines, setLines] = useState<IntercomLine[]>();
	const [failed, setFailed] = useState(false);
	const [peer, setPeer] = useState("");
	const [retry, setRetry] = useState(0);
	const feed = useRef<HTMLDivElement>(null);
	const pinned = useRef(true);
	const reader = useRef<HTMLDialogElement>(null);
	const [full, setFull] = useState(false);
	const resize = () => {
		const el = reader.current;
		if (!el) return;
		const top = feed.current?.scrollTop ?? 0;
		const bottom = pinned.current;
		el.close();
		if (full) el.show();
		else el.showModal();
		setFull(!full);
		requestAnimationFrame(() => {
			if (feed.current) feed.current.scrollTop = bottom ? feed.current.scrollHeight : top;
		});
	};
	useEffect(
		() => subscribeThread(workspaceId, sessionId, setLines, setFailed),
		[workspaceId, sessionId, generation, retry],
	);
	const shown = (lines ?? []).filter((row) => !peer || row.peer === peer);
	const last = shown.at(-1);
	useEffect(() => {
		if (feed.current && pinned.current) feed.current.scrollTop = feed.current.scrollHeight;
	}, [last?.id, peer]);
	const peers = [...new Set(lines?.map((row) => row.peer))];
	const byId = new Map(lines?.map((row) => [row.id, row]));
	return (
		<dialog
			open
			ref={reader}
			aria-label={t("r8.intercom")}
			onCancel={(e) => {
				e.preventDefault();
				if (full) resize();
			}}
			className={
				full
					? "fixed inset-0 m-0 flex h-dvh max-h-none w-screen max-w-none flex-col gap-12 overflow-hidden border-0 bg-container-workspace-bg p-16 text-text-default"
					: "static m-0 flex min-h-0 w-full max-w-none flex-col gap-8 overflow-hidden border-0 bg-transparent p-0 text-text-default"
			}
		>
			<div className="mx-auto flex min-h-0 w-full max-w-[960px] grow flex-col gap-8">
				<div className="flex shrink-0 items-center justify-between gap-8">
					<strong>{t("r8.intercom")}</strong>
					<select
						aria-label={t("r8.peers")}
						className="min-w-0 max-w-[65%] rounded-sm bg-container-elevated-bg p-4 text-text-default tr-text-metadata"
						value={peer}
						onChange={(event) => {
							pinned.current = true;
							setPeer(event.target.value);
						}}
					>
						<option value="">{t("r8.peers")}</option>
						{peers.map((name) => (
							<option key={name}>{name}</option>
						))}
					</select>
					<IconButton
						variant="ghost"
						size="m"
						icon={full ? RiFullscreenExitLine : RiFullscreenLine}
						label={full ? t("r94.restore") : t("r94.expand")}
						data-testid="intercom-expand"
						onClick={resize}
					/>
				</div>
				{failed ? (
					<button
						type="button"
						className="text-feedback-error"
						onClick={() => setRetry((i) => i + 1)}
					>
						{t("common.retry")}
					</button>
				) : !lines ? (
					t("common.loading")
				) : !shown.length ? (
					<p className="py-16 text-text-muted">{t("r8.noMessages")}</p>
				) : null}
				<div
					ref={feed}
					role="log"
					className="flex min-h-0 grow flex-col gap-12 overflow-y-auto overscroll-contain pr-4"
					onScroll={(event) => {
						const el = event.currentTarget;
						pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
					}}
				>
					{shown.map((row) => {
						const parent = row.replyTo ? byId.get(row.replyTo) : undefined;
						const sender = row.incoming ? row.peer : self;
						const recipient = row.incoming ? self : row.peer;
						return (
							<article
								key={row.id}
								data-message={row.id}
								className={
									row.incoming
										? "max-w-[90%] shrink-0 self-start rounded-lg bg-control-bg-hovered p-8"
										: "max-w-[90%] shrink-0 self-end rounded-lg bg-primary-subtle p-8"
								}
							>
								<div className="mb-4 flex items-center gap-8 text-text-muted tr-text-metadata">
									<span className="truncate" title={`${sender} → ${recipient}`}>
										{sender} → {recipient}
									</span>
									{row.at ? (
										<time
											className="shrink-0 tabular-nums"
											title={new Date(row.at).toLocaleString()}
										>
											{new Date(row.at).toLocaleTimeString([], {
												hour: "2-digit",
												minute: "2-digit",
											})}
										</time>
									) : null}
								</div>
								{parent ? (
									<button
										type="button"
										className="mb-4 block w-full truncate border-primary border-l-2 pl-8 text-left text-text-muted tr-text-metadata"
										onClick={() => {
											const target = Array.from(
												feed.current?.querySelectorAll("article") ?? [],
											).find((el) => el.dataset.message === parent.id);
											target?.scrollIntoView({ block: "center" });
										}}
									>
										{parent.text}
									</button>
								) : null}
								<div className="whitespace-pre-wrap break-words text-text-default">{row.text}</div>
							</article>
						);
					})}
				</div>
				{last ? (
					<button
						type="button"
						className="shrink-0 truncate border-border-muted border-t pt-8 text-left text-text-muted tr-text-metadata"
						onClick={() => {
							pinned.current = true;
							if (feed.current) feed.current.scrollTop = feed.current.scrollHeight;
						}}
					>
						{t("r8.latest")} · {last.text}
					</button>
				) : null}
			</div>
		</dialog>
	);
}
