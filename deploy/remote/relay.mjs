import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";

export function relay(token, lan) {
	if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Provide a 32-byte hex host secret");
	const waiting = new Map();
	const peers = new Map();
	const wss = new WebSocketServer({
		noServer: true,
		perMessageDeflate: false,
		maxPayload: 256 * 1024,
	});
	const server = (lan ? https : http).createServer(
		{ ...lan, maxHeaderSize: 4096, headersTimeout: 10000 },
		(req, res) => {
			res.writeHead(req.url === "/healthz" ? 204 : 404).end();
		},
	);
	server.maxConnections = 256;
	const expected = Buffer.from(`Bearer ${token}`);
	let budget = 60;
	const refill = setInterval(() => {
		budget = Math.min(60, budget + 4);
	}, 1000).unref();
	const ping = setInterval(() => {
		for (const socket of wss.clients) {
			if (!socket.alive) {
				socket.terminate();
				continue;
			}
			socket.alive = false;
			socket.ping();
		}
	}, 20000).unref();
	server.on("close", () => {
		clearInterval(ping);
		clearInterval(refill);
	});
	server.on("upgrade", (req, socket, head) => {
		socket.on("error", () => socket.destroy());
		const host = req.url === "/v1/host";
		const route = req.headers["x-br-route"];
		const auth = Buffer.from(req.headers.authorization ?? "");
		const reject = () => socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
		if (
			req.headers.origin !== undefined ||
			!/^[a-f0-9]{64}$/.test(route) ||
			(!host && req.url !== "/v1/client")
		)
			return reject();
		if (host && (auth.length !== expected.length || !timingSafeEqual(auth, expected)))
			return reject();
		if (!host && budget === 0) return reject();
		if (!host) budget--;
		const other = waiting.get(route);
		if (host ? waiting.has(route) : other?.readyState !== WebSocket.OPEN) return reject();
		wss.handleUpgrade(req, socket, head, (ws) => {
			ws.alive = true;
			ws.on("pong", () => {
				ws.alive = true;
			});
			ws.on("error", () => ws.terminate());
			ws.on("close", () => {
				if (waiting.get(route) === ws) waiting.delete(route);
				const peer = peers.get(ws);
				peers.delete(ws);
				peer?.terminate();
			});
			ws.on("message", (data, binary) => {
				const peer = peers.get(ws);
				if (!binary || peer?.readyState !== WebSocket.OPEN || peer.bufferedAmount > 4 * 1024 * 1024)
					return ws.terminate();
				ws.pause();
				peer.send(data, (err) => {
					if (err) ws.terminate();
					else ws.resume();
				});
			});
			if (host) waiting.set(route, ws);
			else {
				waiting.delete(route);
				peers.set(ws, other);
				peers.set(other, ws);
				other.send("ready");
				ws.send("ready");
			}
		});
	});
	return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const lan =
		process.env.RELAY_LAN_TLS === "1"
			? {
					key: readFileSync("/run/secrets/lan_key"),
					cert: readFileSync("/run/secrets/lan_crt"),
					minVersion: "TLSv1.3",
				}
			: undefined;
	relay(readFileSync("/run/secrets/host_token", "utf8").trim(), lan).listen(8080, "0.0.0.0");
}
