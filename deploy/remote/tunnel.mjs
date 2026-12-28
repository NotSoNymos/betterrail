import { execFileSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:http2";
import { connect as tcp } from "node:net";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import tls from "node:tls";
import { createWebSocketStream, WebSocket } from "ws";

export const random = () => randomBytes(32).toString("hex");
export const hash = (s) => createHash("sha256").update(s).digest("hex");
export const isKey = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
export function identity(dir, existing = false) {
	if (!existing) mkdirSync(dir, { recursive: true, mode: 0o700 });
	const path = join(dir, "identity.json");
	if (!existing && !existsSync(path)) {
		const pem = execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"ec",
				"-pkeyopt",
				"ec_paramgen_curve:prime256v1",
				"-nodes",
				"-days",
				"3650",
				"-subj",
				"/CN=BetterRail",
				"-keyout",
				"-",
				"-out",
				"-",
			],
			{ stdio: ["ignore", "pipe", "ignore"] },
		).toString();
		const key = pem.match(/-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/)[0];
		const cert = new X509Certificate(pem).toString();
		writeFileSync(path, JSON.stringify({ key, cert }), { flag: "wx", mode: 0o600 });
	}
	const data = JSON.parse(readFileSync(path));
	return { ...data, pin: hash(new X509Certificate(data.cert).raw) };
}
export function endpoint(url) {
	const u = new URL(url);
	if (u.protocol !== "wss:" || u.username || u.password || u.pathname !== "/" || u.search || u.hash)
		throw new Error("Expected wss://relay.example.org");
	return u.origin;
}
export function channel({ url, route, id, token, pin, signal, ca, mobile = false }) {
	const host = !!token;
	const headers = { "X-BR-Route": route };
	if (host) headers.Authorization = `Bearer ${token}`;
	const ws = new WebSocket(endpoint(url) + (host ? "/v1/host" : "/v1/client"), {
		headers,
		ca,
		handshakeTimeout: 10000,
		maxPayload: 256 * 1024,
		perMessageDeflate: false,
	});
	const stop = () => ws.terminate();
	signal?.addEventListener("abort", stop, { once: true });
	let last = Date.now();
	const watchdog = setInterval(() => {
		if (Date.now() - last > 65000) stop();
	}, 15000).unref();
	ws.on("ping", () => {
		last = Date.now();
	});
	ws.on("close", () => {
		clearInterval(watchdog);
		signal?.removeEventListener("abort", stop);
	});
	ws.on("error", stop);
	return new Promise((resolve, reject) => {
		const fail = () => {
			stop();
			reject(new Error("Relay or peer unavailable"));
		};
		ws.once("close", fail);
		if (signal?.aborted) return fail();
		ws.once("message", (msg, binary) => {
			if (binary || msg.toString() !== "ready") return fail();
			const stream = createWebSocketStream(ws);
			stream.on("error", stop);
			const opts = {
				ALPNProtocols: host ? ["br-mobile/1", "h2"] : mobile ? ["br-mobile/1"] : ["h2"],
				key: id.key,
				cert: id.cert,
				minVersion: "TLSv1.3",
				maxVersion: "TLSv1.3",
				rejectUnauthorized: false,
			};
			// Private self-signed identities: verify the exact DER pin before returning the socket.
			const socket = host
				? new tls.TLSSocket(stream, { ...opts, isServer: true, requestCert: true })
				: tls.connect({ ...opts, socket: stream });
			socket.on("error", stop);
			socket.once("close", stop);
			ws.once("close", () => socket.destroy());
			const timer = setTimeout(stop, 10000).unref();
			socket.once("close", () => clearTimeout(timer));
			socket.once(host ? "secure" : "secureConnect", () => {
				clearTimeout(timer);
				const cert = socket.getPeerCertificate();
				if (
					!cert.raw ||
					Date.parse(cert.valid_to) < Date.now() ||
					Date.parse(cert.valid_from) > Date.now()
				)
					return fail();
				const peer = hash(cert.raw);
				if (pin ? peer !== pin : !host) return fail();
				ws.removeListener("close", fail);
				resolve({ socket, peer });
			});
		});
	});
}
export function readProof(socket, expected) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => socket.destroy(), 90000).unref();
		function fail() {
			clearTimeout(timer);
			reject(new Error("Enrollment failed"));
		}
		function read() {
			const data = socket.read(expected.length);
			if (!data) return;
			clearTimeout(timer);
			socket.off("readable", read);
			socket.off("close", fail);
			if (!timingSafeEqual(data, Buffer.from(expected))) {
				socket.destroy();
				fail();
			} else resolve();
		}
		socket.once("close", fail);
		socket.on("readable", read);
		if (socket.destroyed) fail();
	});
}
function adapt(socket) {
	const readable = new PassThrough(),
		writable = new PassThrough();
	socket.pipe(readable);
	writable.pipe(socket);
	const wrapped = Duplex.from({ readable, writable });
	socket.on("close", () => wrapped.destroy());
	wrapped.on("close", () => socket.destroy());
	return wrapped;
}
export function serveEngine(socket, port) {
	const mux = createServer({ settings: { maxConcurrentStreams: 32 } });
	mux.on("sessionError", () => socket.destroy());
	mux.on("stream", (stream, headers) => {
		stream.on("error", () => stream.destroy());
		if (headers[":method"] !== "CONNECT" || headers[":authority"] !== "betterrail")
			return stream.close();
		const local = tcp({ host: "127.0.0.1", port });
		local.on("error", () => stream.destroy());
		stream.on("close", () => local.destroy());
		local.on("close", () => {
			if (!stream.writableEnded) stream.end();
		});
		local.once("connect", () => {
			if (stream.destroyed) return local.destroy();
			stream.respond({ ":status": 200 });
			stream.pipe(local).pipe(stream);
		});
	});
	mux.emit("connection", adapt(socket));
}
export function clientMux(socket) {
	const mux = connect("https://betterrail", { createConnection: () => adapt(socket) });
	mux.on("error", () => socket.destroy());
	mux.once("close", () => socket.destroy());
	return mux;
}
