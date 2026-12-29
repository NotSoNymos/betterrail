import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { access } from "./access.mjs";
import { approve } from "./approval.mjs";

const methods = new Set([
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

// A one-way, in-memory projection. No session text or desktop commands.
let desktopTabs = null;
const subscribers = new Set();
const validId = (id) => typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
export function publishTabs(rows) {
    if (!Array.isArray(rows) || rows.length > 2000) throw Error("Invalid layout");
    const next = rows.map(({workspaceId, sessionId, group}) => {
        if (!validId(workspaceId) || !validId(sessionId)) throw Error("Invalid tab");
        const tab = {workspaceId, sessionId};
        if (group != null) {
            const {id, title, color, folded} = group;
            if (!validId(id) || typeof title !== "string" || title.length > 100 ||
                !Number.isInteger(color) || color < 0 || color > 5 || typeof folded !== "boolean")
                throw Error("Invalid group");
            tab.group = {id, title, color, folded};
        }
        return tab;
    });
    if (JSON.stringify(next) === JSON.stringify(desktopTabs)) return;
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
	let lastLayout;
	function syncTabs() {
		if (!desktopTabs || socket.destroyed) return;
		const tabs = desktopTabs.filter(tab => auth.request("session.getMessages", tab));
		const encoded = JSON.stringify(tabs);
		if (lastLayout === encoded) return;
		lastLayout = encoded;
		write({ channel: "desktop.tabs", data: { tabs } });
	}
	socket.once("close", () => subscribers.delete(syncTabs));
	let selected;
	ws.on("message", (raw) => {
		try {
			let packet = JSON.parse(raw.toString());
			if (packet.channel) {
				if (!channels.has(packet.channel)) return;
				const d = auth.push(packet.channel, packet.data);
				if (!d) return;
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
				if (!auth.request(method, params)) return deny(packet.id);
				if (!packet.ok) return write({ id: packet.id, ok: false, error: "ПК отклонил запрос" });
				packet = { id: packet.id, ok: true, result: auth.filter(method, params, packet.result) };
				if (method === "session.getMessages") {
					const result = packet.result;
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
			if (packet.id || packet.channel === "session.deleted" || packet.channel === "workspace.removed")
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
				if (method === "session.getMessages") selected = params.sessionId;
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
