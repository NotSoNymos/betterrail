import { randomUUID } from "node:crypto";
import { WebSocket, WebSocketServer } from "ws";
import { access } from "./access.mjs";
import { approve } from "./approval.mjs";

import { answer, question, suggestions } from "./interactions.mjs";

const methods = new Set([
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
		const header = Buffer.alloc(4);
		header.writeUInt32BE(payload.length);
		queued += header.length + payload.length;
		queue.push({ bytes: header, offset: 0 }, { bytes: payload, offset: 0 });
		if (queue.length === 2) pump();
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
	function syncTabs() {
		if (!desktopTabs || socket.destroyed) return;
		const tabs = desktopTabs.filter((tab) => auth.request("session.getMessages", tab));
		const data = { tabs, revision: revision ?? "" };
		const encoded = JSON.stringify(data);
		if (lastLayout === encoded) return;
		lastLayout = encoded;
		write({ channel: "desktop.tabs", data });
	}
	socket.once("close", () => subscribers.delete(syncTabs));
	let selected, form;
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
					if (e.type === "message_update") {
						const delta = e.assistantMessageEvent;
						if (delta?.type !== "text_delta") return;
						packet.data = { sessionId: selected, type: "text_delta", delta: delta.delta };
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
				packet = { id: packet.id, ok: true, result: auth.filter(method, params, packet.result) };
				if (method === "session.list")
					for (const row of packet.result)
						titles.set(row.sessionId, String(row.title || row.firstPrompt || "").slice(0, 120));
				if (method === "session.getMessages") {
					const result = packet.result;
					if (selected === params.sessionId && record.role === "developer") {
						result.suggestions = suggestions(result.summary.state, result.messages);
						form = auth.directPrompts ? question(result.summary.state, result.messages) : undefined;
						if (form) result.ask = form;
					}
					const messages = [];
					let left = 2000000;
					for (const msg of result.messages.slice(-500).reverse()) {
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
						});
						left -= Math.min(body.length, max);
						if (left <= 0) break;
					}
					result.total = result.messages.length;
					result.messages = messages.reverse();
				}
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
