import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";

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

export function serveMobile(socket, port) {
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
	socket.on("close", () => ws.terminate());
	ws.on("error", end);
	ws.on("close", () => socket.destroy());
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
		if (socket.writableLength > limit) return end();
		const header = Buffer.alloc(4);
		header.writeUInt32BE(payload.length);
		socket.write(header);
		socket.write(payload);
	}
	let selected;
	ws.on("message", (raw) => {
		try {
			const packet = JSON.parse(raw.toString());
			if (packet.channel) {
				if (!channels.has(packet.channel)) return;
				const d = packet.data;
				if (packet.channel === "server.welcome")
					packet.data = { protocolVersion: d.protocolVersion };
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
				const method = pending.get(packet.id);
				if (!method) return;
				pending.delete(packet.id);
				ws.send(JSON.stringify({ ack: [packet.id] }));
				if (method === "session.getMessages" && packet.ok) {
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
				const { id, method, params } = JSON.parse(bytes.toString());
				if (
					typeof id !== "string" ||
					!/^m[0-9]{1,14}$/.test(id) ||
					pending.has(id) ||
					!methods.has(method) ||
					pending.size >= 96
				)
					return end();
				if (method === "session.getMessages") selected = params.sessionId;
				pending.set(id, method);
				ws.send(JSON.stringify({ id, method, params }));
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
