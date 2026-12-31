import { createHash, randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import { access } from "./access.mjs";
import { approve } from "./approval.mjs";

import { answer, question, suggestions } from "./interactions.mjs";

const methods = new Set([
	"mobile.start",
	"mobile.leave",
	"mobile.older",
	"mobile.steps",
	"mobile.preview",
	"ask.answer",
	"desktop.edit",
	"project.list",
	"workspace.list",
	"session.list",
	"session.stateList",
	"session.getMessages",
	"chat.create",
	"session.create",
	"session.nudge",
	"session.toggleModelPause",
	"session.abort",
	"todo.list",
	"session.intercom",
]);
const channels = new Set([
	"server.welcome",
	"session.created",
	"session.deleted",
	"session.state",
	"pi.event",
	"workspace.created",
	"workspace.removed",
	"project.updated",
]);
const pages = new Set(["session.getMessages", "todo.list", "session.intercom"]);
const communication = name => typeof name === "string" && /^intercom(?:$|[_.-])/.test(name);

export function visibleMessages(rows) {
	return rows.flatMap(msg => {
		if (msg.role === "custom" && ["intercom_message", "intercom_sent"].includes(msg.customType))
			return [];
		if (msg.role === "toolResult" && communication(msg.toolName)) return [];
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) return [msg];
		const content = msg.content.filter(part => part.type !== "toolCall" || !communication(part.name));
		return content.length || !msg.content.length ? [{...msg, content}] : [];
	});
}

// Only the open page has a baseline. Ordered TLS frames carry a replacement suffix.
export function pageDelta(method, before, after) {
	if (method !== "session.getMessages" || !before) return after;
	let keep = 0;
	while (keep < before.messages.length && keep < after.messages.length &&
		JSON.stringify(before.messages[keep]) === JSON.stringify(after.messages[keep])) keep++;
	return {...after, keep, messages: after.messages.slice(keep)};
}
// Keep tool bodies local. Symbols are never serialized to the mobile wire.
const bodies = Symbol("steps");
export function collapseSteps(rows) {
	const out = [];
	let steps = [];
	function flush() {
		if (!steps.length) return;
		const names = new Map();
		const hash = createHash("sha256");
		for (const step of steps) {
			const name = step.toolName || "Инструмент";
			names.set(name, (names.get(name) || 0) + 1);
			hash.update(JSON.stringify(step));
		}
		const content = Array.from(names, ([key,n]) => n > 1 ? key + " ×" + n : key)
			.slice(0,3).join(", ").slice(0,180) + (names.size > 3 ? "…" : "");
		out.push({role:"steps",content,count:steps.length,block:hash.digest("hex"),[bodies]:steps});
		steps = [];
	}
	for (let i=0; i<rows.length; i++) {
		const row = rows[i];
		if (row.role === "toolResult") {
			steps.push(row);
			continue;
		}
		let text = row.content;
		if (row.role === "assistant" && row.calls?.length &&
			row.calls.every((name,j) => rows[i+j+1]?.role === "toolResult" && rows[i+j+1].toolName === name)) {
			const suffix = row.calls.map(name => "↳ " + name).join("\n");
			if (text === suffix) continue;
			if (text.endsWith("\n" + suffix)) text = text.slice(0,-suffix.length-1);
		}
		if (!text.trim()) continue;
		flush();
		out.push({role:row.role, content:text});
	}
	flush();
	return out;
}

// Limit the phone payload by both count and size. Never split a message across pages.
function pageStart(rows, end, initial = false) {
	let start = end, left = initial ? 2 * 1024 * 1024 : 256 * 1024;
	while (start > 0 && end - start < (initial ? 500 : 50)) {
		const bytes = Buffer.byteLength(JSON.stringify(rows[start - 1]));
		if (start < end && bytes > left) break;
		left -= bytes;
		start--;
	}
	return start;
}

function stamp(rows, end) {
	const hash = createHash("sha256");
	for (let i = 0; i < end; i++) hash.update(JSON.stringify(rows[i]));
	return hash.digest("base64url");
}

export function historyDelta(w, value) {
	const rows = value.messages;
	const previous = w.before?.messages;
	let first = w.first ?? 0;
	let cut = first;
	const resume = w.resume;
	let reset = !previous;
	if (previous && first <= rows.length) {
		while (cut < rows.length && cut < previous.length) {
			const a = rows[cut], b = previous[cut];
			if (a.role !== b.role || a.content !== b.content || a.block !== b.block) break;
			cut++;
		}
	} else if (!previous && resume && Number.isSafeInteger(resume.first) &&
		Number.isSafeInteger(resume.end) && resume.first >= 0 && resume.first < resume.end &&
		resume.end <= rows.length && stamp(rows,resume.end) === resume.stamp) {
		first = resume.first;
		cut = resume.end;
		reset = false;
	}
	const tail = pageStart(rows, rows.length, true);
	if (reset || first >= rows.length || cut < tail) first = cut = tail;
	w.first = first;
	const result = {...value, first, keep:cut - first, messages:rows.slice(cut)};
	if (w.stamped) result.stamp = stamp(rows,rows.length);
	return result;
}

export function selectedSpaces(spaces, tabs, active) {
	if (!tabs) return spaces;
	const wanted = new Set(tabs.map(tab => tab.workspaceId));
	if (active) wanted.add(active.workspaceId);
	return spaces.filter(space => wanted.has(space.id));
}

const limit = 16 * 1024 * 1024;

// One authoritative desktop. Changes are never replayed to a replacement socket.
let desktop, revision, inFlight;
function finish(ok) {
	const wait = inFlight;
	if (!wait) return;
	inFlight = undefined;
	clearTimeout(wait.timer);
	wait.reply(ok);
}
export function attachDesktop(server, port) {
	const wss = new WebSocketServer({
		noServer: true,
		maxPayload: 512 * 1024,
		perMessageDeflate: false,
	});
	server.on("upgrade", (req, socket, head) => {
		if (
			req.url !== "/tabs" ||
			req.headers.host !== `127.0.0.1:${server.address().port}` ||
			![`http://localhost:${port}`, `http://127.0.0.1:${port}`].includes(req.headers.origin) ||
			req.headers.authorization ||
			req.headers["sec-websocket-protocol"] ||
			desktop
		)
			return socket.destroy();
		wss.handleUpgrade(req, socket, head, (client) => {
			desktop = client;
			client.on("error", () => client.terminate());
			client.on("close", () => {
				if (desktop !== client) return;
				desktop = undefined;
				revision = undefined;
				finish(false);
				for (const notify of subscribers) notify();
			});
			client.on("message", (bytes, binary) => {
				try {
					if (binary) throw new Error();
					const packet = JSON.parse(bytes.toString());
					if (!validId(packet.revision)) throw new Error();
					publishTabs(packet.rows, packet.revision);
					if (inFlight && packet.ack === inFlight.id) finish(packet.ok === true);
				} catch {
					client.terminate();
				}
			});
		});
	});
}
export function tabChange(raw, auth, role, rows, titles) {
	if (role !== "developer" || !raw || !auth.request("session.getMessages", raw)) return;
	const { op, workspaceId, sessionId, target, title, color, folded } = raw;
	const cmd = { op, workspaceId, sessionId };
	const current = rows.find((t) => t.workspaceId === workspaceId && t.sessionId === sessionId);
	if (op === "open" && !current) return { ...cmd, title: titles.get(sessionId) ?? "" };
	if (!current) return;
	const group = current.group;
	const allowed = (id) =>
		rows.filter((t) => t.group?.id === id).every((t) => auth.request("session.getMessages", t));
	if (op === "close") return cmd;
	if (["before", "after", "blockBefore", "blockAfter"].includes(op)) {
		const ref = rows.find((t) => t.workspaceId === workspaceId && t.sessionId === target);
		if (
			op.startsWith("block") &&
			((group && !allowed(group.id)) || (ref?.group && !allowed(ref.group.id)))
		)
			return;
		if (ref && target !== sessionId && auth.request("session.getMessages", ref))
			return { ...cmd, target };
		return;
	}
	if (group && !allowed(group.id)) return;
	if (op === "leave" && group) return cmd;
	if (
		op === "join" &&
		validId(target) &&
		rows.some((t) => t.workspaceId === workspaceId && t.group?.id === target) &&
		allowed(target)
	)
		return { ...cmd, target };
	if (op === "fold" && group && typeof folded === "boolean") return { ...cmd, folded };
	if (
		(op === "create" || (op === "edit" && group)) &&
		typeof title === "string" &&
		title.trim() &&
		title.length <= 100 &&
		!Array.from(title).some((ch) => ch.charCodeAt(0) < 32) &&
		Number.isInteger(color) &&
		color >= 0 &&
		color < 6
	)
		return { ...cmd, title: title.trim(), color };
}
let desktopTabs = null;
const subscribers = new Set();
const validId = (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
function publishTabs(rows, nextRevision) {
	if (!Array.isArray(rows) || rows.length > 2000) throw new Error("Invalid layout");
	const next = rows.map(({ workspaceId, sessionId, group }) => {
		if (!validId(workspaceId) || !validId(sessionId)) throw new Error("Invalid tab");
		const tab = { workspaceId, sessionId };
		if (group != null) {
			const { id, title, color, folded } = group;
			if (
				!validId(id) ||
				typeof title !== "string" ||
				title.length > 100 ||
				!Number.isInteger(color) ||
				color < 0 ||
				color > 5 ||
				typeof folded !== "boolean"
			)
				throw new Error("Invalid group");
			tab.group = { id, title, color, folded };
		}
		return tab;
	});
	revision = nextRevision;
	desktopTabs = next;
	for (const notify of subscribers) notify();
}

export function serveMobile(socket, port, record, { root, audit, allowPrompt }) {
	const auth = access(record);
	const device = record.pin.slice(0, 12);
	const ac = new AbortController();
	const seen = new Set();
	let nextMutation = 0;
	let reviewing = false,
		nextPrompt = 0,
		budget = 256,
		last = performance.now();
	const deny = (id) => {
		audit("denied", device);
		write({ id, ok: false, error: "Нет разрешения или истекло время подтверждения" });
	};
	function submit(id, method, params) {
		if (ac.signal.aborted || socket.destroyed || ws.readyState !== WebSocket.OPEN) return;
		if (!auth.request(method, params)) return deny(id);
		pending.set(id, { method, params });
		// session.nudge is the legacy phone RPC. The engine reserves it for TODO control messages.
		if (method === "session.nudge") {
			const { sessionId, text } = params;
			ws.send(JSON.stringify({ id, method: "session.prompt", params: { sessionId, text } }));
			return;
		}
		ws.send(JSON.stringify({ id, method, params }));
	}
	async function reviewPrompt(id, method, params) {
		if (reviewing || Date.now() < nextPrompt) return deny(id);
		reviewing = true;
		nextPrompt = Date.now() + 10000;
		audit("awaiting_prompt", device);
		try {
			const ok = await approve(root, ac.signal, device, auth.project(params.workspaceId), params);
			if (!ok) {
				if (!socket.destroyed) deny(id);
				return;
			}
			audit("approved", device);
			submit(id, method, params);
		} catch {
			end();
		} finally {
			reviewing = false;
		}
	}

	const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?client=client-${randomUUID()}&protocol=151`, {
		perMessageDeflate: false,
		maxPayload: 64 * 1024 * 1024,
		handshakeTimeout: 8000,
	});
	const pending = new Map();
	const end = () => {
		socket.destroy();
		ws.terminate();
	};
	socket.on("close", () => {
		ac.abort();
		ws.terminate();
	});
	socket.setTimeout(600000, end);
	ws.on("error", end);
	ws.on("close", () => socket.destroy());
	// Keep TLS writes below the relay's 256 KiB WebSocket message limit.
	// Serialize callbacks so TLS cannot coalesce a burst of writes into one frame.
	const queue = [];
	let queued = 0;
	function pump() {
		if (!queue.length || socket.destroyed) return;
		const item = queue[0];
		const chunk = item.bytes.subarray(item.offset, item.offset + 64 * 1024);
		socket.write(chunk, (err) => {
			if (err) return end();
			item.offset += chunk.length;
			if (item.offset === item.bytes.length) {
				queued -= item.bytes.length;
				queue.shift();
			}
			pump();
		});
	}
	function write(packet) {
		const payload = Buffer.from(JSON.stringify(packet));
		if (payload.length > limit) {
			if (packet.id)
				return write({
					id: packet.id,
					ok: false,
					error: "Ответ слишком большой для мобильного клиента",
				});
			return;
		}
		if (queued + payload.length + 4 > 2 * limit || queue.length >= 2048) return end();
		const frame = Buffer.allocUnsafe(payload.length + 4);
		frame.writeUInt32BE(payload.length);
		payload.copy(frame, 4);
		queued += frame.length;
		queue.push({ bytes: frame, offset: 0 });
		if (queue.length === 1) pump();
	}
	const titles = new Map();
	let lastLayout;
	function applyEdit(id, raw) {
		const reply = (ok) => {
			if (!socket.destroyed)
				write(
					ok
						? { id, ok: true, result: {} }
						: {
								id,
								ok: false,
								error: "Раскладка изменилась или ПК недоступен. Повторите действие.",
							},
				);
		};
		const cmd = tabChange(raw, auth, record.role, desktopTabs ?? [], titles);
		if (
			!cmd ||
			!revision ||
			raw.revision !== revision ||
			desktop?.readyState !== WebSocket.OPEN ||
			inFlight
		)
			return reply(false);
		const key = randomUUID();
		inFlight = { id: key, reply, timer: setTimeout(() => finish(false), 5000) };
		desktop.send(JSON.stringify({ ...cmd, revision, id: key }));
	}
	const directory = new Map();
	let currentProject, tabsOnly = false;
	function syncTabs() {
		if (!desktopTabs || socket.destroyed) return;
		const tabs = desktopTabs.filter((tab) => auth.request("session.getMessages", tab));
		const data = { tabs, revision: revision ?? "" };
		if (tabsOnly && currentProject && desktopTabs.some(t => {
			const entry = directory.get(t.workspaceId);
			return auth.project(t.workspaceId) === currentProject &&
				(!entry || (!entry.complete && !entry.requested.has(t.sessionId)));
		}))
			data.unlisted = true;
		const encoded = JSON.stringify(data);
		if (lastLayout === encoded) return;
		lastLayout = encoded;
		write({ channel: "desktop.tabs", data });
	}
	socket.once("close", () => subscribers.delete(syncTabs));
	let selected, form, watch, starting = false, heartbeat, queuedStart;
	// These IDs cannot collide with phone RPCs. Local reads use the same ACLs as ordinary calls.
	function local(method, raw, previewOnly = false) {
		const params = auth.request(method, raw);
		if (!params || pending.size >= 96 || socket.destroyed || ws.readyState !== WebSocket.OPEN)
			return Promise.reject(new Error("Unavailable"));
		if (method === "workspace.list") params.includeDiffStats = false;
		if (method === "session.list" && Array.isArray(raw.sessionIds)) params.sessionIds = raw.sessionIds;
		if (method === "session.getMessages") {
			params.mobileFrom = 0;
			if (previewOnly) params.previewOnly = true;
		}
		const id = "local-" + randomUUID();
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => {
				pending.delete(request.key);
				reject(new Error("Engine timeout"));
			}, 25000).unref();
			const request={key:id,method, params, watch, finish: result => {
				clearTimeout(timeout);
				if (result === undefined) reject(new Error("Unavailable"));
				else resolve(result);
			}};
			pending.set(id, request);
			ws.send(JSON.stringify({id, method, params}));
		});
	}
	async function start(id, raw) {
		if (!raw || typeof raw !== "object") return deny(id);
		if (starting) {
			if (queuedStart) deny(queuedStart.id);
			queuedStart = {id, raw};
			return;
		}
		starting = true;
		if (!heartbeat) heartbeat = setInterval(() => {
			if (!socket.destroyed) write({channel:"live.ping", data:{}});
		}, 25000).unref();
		try {
			const projects = await local("project.list", {});
			const project = projects.find(p => p.id === raw.projectId) ?? projects[0];
			if (raw.early === true) write({channel:"mobile.projects",data:{projects}});
			const spaces = project ? await local("workspace.list", {projectId:project.id}) : [];
			for (const [id, entry] of directory)
				if (entry.project !== auth.project(id)) directory.delete(id);
			const onlyOpen = raw.openOnly === true;
			const active = validId(raw.active?.sessionId) && validId(raw.active?.workspaceId)
				? raw.active : undefined;
			const needed = onlyOpen ? selectedSpaces(spaces,desktopTabs ?? [],active) : spaces;
			const selections = new Map();
			if (onlyOpen) for (const ref of [...(desktopTabs ?? []), active]) {
				if (!ref) continue;
				if (!selections.has(ref.workspaceId)) selections.set(ref.workspaceId, new Set());
				selections.get(ref.workspaceId).add(ref.sessionId);
			}
			let next = 0;
			const loaded = new Map();
			await Promise.all(Array.from({length:Math.min(6,needed.length)}, async () => {
				while (next < needed.length && !queuedStart) {
					const workspaceId = needed[next++].id;
					const cached = directory.get(workspaceId);
					const sessionIds = onlyOpen ? [...(selections.get(workspaceId) ?? [])] : undefined;
					if (raw.reuse === true && cached && cached.project === project.id &&
						(cached.complete || sessionIds?.every(id => cached.rows.has(id)))) {
						loaded.set(workspaceId,cached.rows);
						continue;
					}
					const list = await local("session.list", {workspaceId,sessionIds});
					const rows = new Map();
					for (const row of list) {
						const title = String(row.title || row.firstPrompt || "").slice(0,160);
						rows.set(row.sessionId,{...row,title,firstPrompt:undefined});
					}
					loaded.set(workspaceId,rows);
					directory.delete(workspaceId);
					directory.set(workspaceId,{project:project.id,rows,complete:!onlyOpen,requested:selections.get(workspaceId) ?? new Set()});
					while (directory.size > 64) directory.delete(directory.keys().next().value);
				}
			}));
			if (socket.destroyed) return;
			if (queuedStart) return write({id,ok:false,error:"Проект изменился"});
			const visible = [];
			if (onlyOpen) {
				const seen = new Set();
				for (const ref of [...(desktopTabs ?? []),active]) {
					if (!ref || seen.has(ref.sessionId)) continue;
					const row = loaded.get(ref.workspaceId)?.get(ref.sessionId);
					if (row && auth.request("session.getMessages",row)) {
						visible.push(row);
						seen.add(ref.sessionId);
					}
				}
			} else {
				for (const list of loaded.values())
					for (const row of list.values()) if (auth.request("session.getMessages",row)) visible.push(row);
			}
			tabsOnly = onlyOpen;
			currentProject = project?.id;
			subscribers.add(syncTabs);
			syncTabs();
			write({id,ok:true,result:{projects,projectId:project?.id,spaces,rows:visible,openOnly:onlyOpen}});
		} catch {
			if (!socket.destroyed) write({id,ok:false,error:"Не удалось получить список чатов"});
		} finally {
			starting = false;
			if (queuedStart && !socket.destroyed) {
				const next = queuedStart;
				queuedStart = undefined;
				void start(next.id, next.raw);
			}
		}
	}
	function leave() {
		clearTimeout(watch?.timer);
		if (watch?.id && !socket.destroyed) write({id:watch.id,ok:false,error:"Вкладка закрыта"});
		watch = selected = form = undefined;
	}
	socket.once("close", () => {
		clearInterval(heartbeat);
		leave();
		for (const item of pending.values()) item.finish?.();
		pending.clear();
	});
	function invalidate() {
		const w = watch;
		if (!w) return;
		if (w.busy) { w.dirty = true; return; }
		if (!w.timer) w.timer = setTimeout(() => stream(w), 90);
	}
	async function stream(w) {
		if (watch !== w) return;
		w.timer = undefined;
		w.busy = true;
		const commit = w.commit, finished = w.finished;
		w.commit = false;
		try {
			const value = await local(w.method, w.params);
			if (watch !== w) return;
			if (!auth.request(w.method, w.params)) return leave();
			const result = w.paged ? historyDelta(w, value) : pageDelta(w.method, w.before, value);
			const metadata = w.paged ? JSON.stringify({...value,messages:undefined}) : JSON.stringify(value);
			const changed = !w.before || w.metadata !== metadata ||
				(w.paged && (result.messages.length || value.messages.length !== w.before.messages.length));
			if (changed || commit) {
				w.metadata = metadata;
				if (Buffer.byteLength(JSON.stringify(result)) > limit - 1024) throw Error();
				write({channel:"live.page", data:{sessionId:selected,token:w.token,result,
					commit:!!commit && w.turn === finished}});
			}
			w.before = value;
			if (w.id) write({id:w.id,ok:true,result:{}});
			w.id = undefined;
		} catch {
			if (watch !== w) return;
			if (w.id) { write({id:w.id,ok:false,error:"Не удалось открыть вкладку"}); w.id = undefined; }
			else write({channel:"live.error", data:{sessionId:selected,token:w.token}});
			leave();
		} finally {
			w.busy = false;
			if (watch === w && w.dirty) { w.dirty = false; invalidate(); }
		}
	}
	// A form belongs to this tunnel and only to its selected session.
	function respond(id, raw) {
		const scope = auth.request("session.getMessages", raw);
		if (!auth.directPrompts || !scope || scope.sessionId !== selected || !form) return deny(id);
		const response = answer(form, raw);
		if (!response || !allowPrompt()) return deny(id);
		const params = { sessionId: selected, toolCallId: form.toolCallId, response };
		form = undefined;
		audit("ask.answer", device);
		pending.set(id, { method: "ask.answer", params: scope });
		ws.send(JSON.stringify({ id, method: "session.respondToTool", params }));
	}
	ws.on("message", (raw) => {
		try {
			let packet = JSON.parse(raw.toString());
			if (packet.channel) {
				if (!channels.has(packet.channel)) return;
				const d = auth.push(packet.channel, packet.data);
				if (!d) return;
				if (packet.channel === "server.welcome") {
					d.livePages = 1;
					d.fastDirectory = true;
				}
				const source = packet.data;
				if (packet.channel === "session.created" || packet.channel === "workspace.removed")
					directory.delete(source.workspaceId ?? source.id);
				if (packet.channel === "project.updated") directory.clear();
				if (packet.channel === "session.deleted")
					for (const entry of directory.values()) entry.rows.delete(d.sessionId);
				if (packet.channel === "session.state") {
					const entry = directory.get(source.workspaceId)?.rows.get(d.sessionId);
					if (entry) {
						entry.state = d.state;
						if (source.title) entry.title = String(source.title).slice(0,160);
					}
				}
				if (watch && !auth.request(watch.method, watch.params)) leave();
				if (tabsOnly && packet.channel === "session.state" && selected !== d.sessionId &&
					!desktopTabs?.some(tab => tab.sessionId === d.sessionId)) return;
				if (watch && d.sessionId === selected) {
					if (packet.channel === "session.state") {
						const state = JSON.stringify(d.state);
						if (watch.state !== state) invalidate();
						watch.state = state;
					}
				}
				if (
					d.sessionId === selected &&
					(packet.channel === "session.deleted" ||
						(packet.channel === "session.state" &&
							d.state?.needsInput?.toolCallId !== form?.toolCallId))
				)
					form = undefined;
				packet = { channel: packet.channel, data: d };
				if (packet.channel === "pi.event") {
					if (!selected || d.sessionId !== selected) return;
					const e = d.event ?? d;
					if (watch) {
						if (e.type === "message_start" && e.message?.role === "assistant") watch.turn++;
						if (e.type === "message_update" && e.assistantMessageEvent?.type === "text_delta" &&
							watch.finished === watch.turn) watch.turn++;
						if (["message_end","agent_settled","agent_end","session_info_changed","tool_execution_end"].includes(e.type)) {
							if ((e.type === "message_end" && e.message?.role === "assistant") ||
								e.type === "agent_settled" || e.type === "agent_end") {
								watch.commit = watch.method === "session.getMessages";
								watch.finished = watch.turn;
							}
							invalidate();
						}
						if (watch.method !== "session.getMessages" || e.type !== "message_update") return;
					}
					if (e.type === "message_update") {
						const delta = e.assistantMessageEvent;
						if (delta?.type !== "text_delta") return;
						packet.data = { sessionId: selected, type: "text_delta", delta: delta.delta, token: watch?.token };
					} else if (
						["agent_settled", "agent_end", "session_info_changed", "message_end"].includes(e.type)
					) {
						packet.data = { sessionId: selected, type: e.type };
					} else return;
				}
			} else {
				const item = pending.get(packet.id);
				if (!item) return;
				const { method, params } = item;
				pending.delete(packet.id);
				ws.send(JSON.stringify({ ack: [packet.id] }));
				if (item.finish && (!packet.ok || !auth.request(method, params))) return item.finish();
				if (method === "ask.answer") {
					if (
						!auth.request("session.getMessages", params) ||
						!packet.ok ||
						packet.result?.ok !== true
					)
						return write({
							id: packet.id,
							ok: false,
							error: "Ответ не принят. Проверьте, открыт ли ещё вопрос.",
						});
					invalidate();
					return write({ id: packet.id, ok: true, result: {} });
				}
				if (!auth.request(method, params)) return deny(packet.id);
				if (method === "session.nudge" && (!packet.ok || packet.result?.ok !== true))
					return write({
						id: packet.id,
						ok: false,
						error:
							"Сообщение не принято. Обновите чат и проверьте состояние агента и модели на ПК.",
					});
				if (!packet.ok) return write({ id: packet.id, ok: false, error: "ПК отклонил запрос" });
				const reply = packet.result;
				packet = { id: packet.id, ok: true, result: auth.filter(method, params, reply) };
				if (method === "session.getMessages" && item.finish) {
					if (item.watch !== watch) return item.finish();
					if (params.previewOnly) {
						const preview = reply.preview;
						if (
							typeof preview?.content !== "string" ||
							Buffer.byteLength(preview.content) > 2 * 1024 * 1024
						)
							return item.finish();
						return item.finish({
							title: String(preview.title || "Макет").slice(0, 120),
							svg: preview.svg === true,
							content: preview.content,
						});
					}
					if (Array.isArray(reply.mobileRows)) {
						item.bytes = (item.bytes || 0) + raw.length;
						if (item.bytes > 48 * 1024 * 1024) return item.finish();
						item.rows ??= [];
						for (const row of reply.mobileRows) item.rows.push(row);
						if (reply.mobileNext !== undefined) {
							if (
								reply.mobileNext !== item.rows.length ||
								reply.mobileNext <= params.mobileFrom ||
								pending.size >= 96
							)
								return item.finish();
							params.mobileFrom = reply.mobileNext;
							const id = "local-" + randomUUID();
							pending.set(id, item);
							item.key = id;
							ws.send(JSON.stringify({ id, method, params }));
							return;
						}
						packet.result.messages = item.rows;
						if (typeof reply.mockup === "string") packet.result.mockup = reply.mockup.slice(0, 120);
					}
				}
				if (method === "session.create" || method === "chat.create")
					directory.delete(packet.result.workspace.id);
				if (method === "session.list")
					for (const row of packet.result)
						titles.set(row.sessionId, String(row.title || row.firstPrompt || "").slice(0, 120));
				if (method === "session.getMessages") {
					const result = packet.result;
					if ((!item.watch || item.watch === watch) && selected === params.sessionId && record.role === "developer") {
						result.suggestions = suggestions(result.summary.state, result.messages);
						form = auth.directPrompts ? question(result.summary.state, result.messages) : undefined;
						if (form) result.ask = form;
					}
					const messages = [];
					const paged = item.finish && item.watch?.paged;
					let left = paged ? Infinity : 2000000;
					result.messages = visibleMessages(result.messages);
					for (const msg of (paged ? result.messages : result.messages.slice(-500)).reverse()) {
						const text =
							typeof msg.content === "string"
								? msg.content
								: (Array.isArray(msg.content) ? msg.content : [])
										.map((part) =>
											part.type === "text"
												? part.text
												: part.type === "toolCall"
													? `↳ ${part.name}`
													: part.type === "image"
														? "[Изображение]"
														: "",
										)
										.filter(Boolean)
										.join("\n");
						const body = text || msg.errorMessage;
						if (!body) continue;
						const max = Math.min(left, msg.role === "toolResult" ? 2000 : 48000);
						messages.push({
							role: msg.role,
							content: body.length > max ? `${body.slice(0, max)}…` : body,
							toolName: msg.toolName,
							calls: paged && msg.role === "assistant" && Array.isArray(msg.content)
								? msg.content.filter(p => p.type === "toolCall").map(p => p.name) : undefined,
						});
						left -= Math.min(body.length, max);
						if (left <= 0) break;
					}
					result.total = result.messages.length;
					result.messages = paged ? collapseSteps(messages.reverse()) : messages.reverse();
				}
				if (item.finish) return item.finish(packet.result);
				if (["session.nudge","ask.answer","session.abort","session.toggleModelPause"].includes(method)) invalidate();
			}
			write(packet);
			if (packet.id && !socket.destroyed) subscribers.add(syncTabs);
			if (
				packet.id ||
				packet.channel === "session.deleted" ||
				packet.channel === "workspace.removed"
			)
				syncTabs();
		} catch {
			end();
		}
	});
	let size = 0;
	function read() {
		try {
			while (ws.readyState === WebSocket.OPEN) {
				if (!size) {
					const header = socket.read(4);
					if (!header) return;
					size = header.readUInt32BE();
					if (!size || size > 256 * 1024) return end();
				}
				const bytes = socket.read(size);
				if (!bytes) return;
				size = 0;
				const { id, method, params: raw } = JSON.parse(bytes.toString());
				if (
					typeof id !== "string" ||
					!/^m[0-9]{1,14}$/.test(id) ||
					seen.has(id) ||
					seen.size >= 50000 ||
					!methods.has(method) ||
					pending.size >= 96
				)
					return end();
				const now = performance.now();
				budget = Math.min(256, budget + (now - last) * 0.04);
				last = now;
				if (--budget < 0) return end();
				seen.add(id);
				if (method === "mobile.start") { void start(id, raw); continue; }
				if (method === "mobile.preview") {
					const w = watch;
					if (
						!w?.before?.mockup ||
						w.method !== "session.getMessages" ||
						raw?.token !== w.token ||
						raw.sessionId !== selected ||
						raw.workspaceId !== w.params.workspaceId ||
						!auth.request(w.method, w.params) ||
						w.previewing
					) {
						deny(id);
						continue;
					}
					w.previewing = true;
					void local(w.method, w.params, true)
						.then((result) => {
							if (watch !== w || !auth.request(w.method, w.params)) return deny(id);
							write({ id, ok: true, result });
						})
						.catch(() =>
							write({ id, ok: false, error: "Макет недоступен. Проверьте файл на ПК (до 2 МиБ)." }),
						)
						.finally(() => {
							w.previewing = false;
						});
					continue;
				}
				if (method === "mobile.steps") {
					const w = watch;
					if (!w?.paged || !w.before || raw?.token !== w.token ||
						raw.sessionId !== selected || raw.workspaceId !== w.params.workspaceId ||
						!Number.isSafeInteger(raw.index) || raw.index < w.first ||
						!auth.request("session.getMessages", w.params)) {
						deny(id);
						continue;
					}
					const group = w.before.messages[raw.index];
					const offset = raw.offset;
					if (!group?.[bodies] || group.block !== raw.block || !Number.isSafeInteger(offset) ||
						offset < 0 || offset >= group.count) {
						deny(id);
						continue;
					}
					write({id,ok:true,result:{messages:group[bodies].slice(offset,offset+100)}});
					continue;
				}
				if (method === "mobile.older") {
					const w = watch;
					if (!w?.paged || !w.before || !w.first || raw?.token !== w.token ||
						raw.sessionId !== selected || raw.workspaceId !== w.params.workspaceId ||
						raw.before !== w.first || !auth.request("session.getMessages", w.params)) {
						deny(id);
						continue;
					}
					const before = w.first;
					w.first = pageStart(w.before.messages, before);
					// Serialize the prepend before any subsequent live patch using the new offset.
					write({channel:"live.older", data:{sessionId:selected,token:w.token,before,
						first:w.first,messages:w.before.messages.slice(w.first,before)}});
					write({id,ok:true,result:{}});
					continue;
				}
				if (method === "mobile.leave") { leave(); write({id,ok:true,result:{}}); continue; }
				if (method === "ask.answer") {
					respond(id, raw);
					continue;
				}
				if (method === "desktop.edit") {
					applyEdit(id, raw);
					continue;
				}
				const params = auth.request(method, raw);
				if (!params) {
					deny(id);
					continue;
				}
				if (method === "session.nudge") {
					if (!auth.directPrompts) void reviewPrompt(id, method, params);
					else if (allowPrompt()) {
						audit("session.nudge", device);
						submit(id, method, params);
					} else {
						audit("prompt_limit", device);
						write({ id, ok: false, error: "Слишком частая отправка. Повторите через секунду." });
					}
					continue;
				}
				if (pages.has(method) && Number.isSafeInteger(raw.token)) {
					leave();
					selected = params.sessionId;
					watch = {id, token:raw.token, params, method, turn:0,
						paged:method === "session.getMessages" && raw.paged === true,
						stamped:raw.stamped === true, resume:raw.resume};
					void stream(watch);
					continue;
				}
				if (method === "session.getMessages" && selected !== params.sessionId) {
					selected = params.sessionId;
					form = undefined;
				}
				if (
					["session.abort", "session.toggleModelPause", "session.create", "chat.create"].includes(
						method,
					)
				) {
					if (now < nextMutation) {
						deny(id);
						continue;
					}
					nextMutation = now + 1000;
					audit(method, device);
				}
				submit(id, method, params);
			}
		} catch {
			end();
		}
	}
	ws.once("open", () => {
		socket.on("readable", read);
		read();
	});
}
