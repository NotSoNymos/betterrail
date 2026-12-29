import { publishTabs } from "./mobile.mjs";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import qr from "qrcode-generator";
import { WebSocket } from "ws";
import { grant } from "./access.mjs";
import { replace } from "./security.mjs";
import { endpoint, hash, identity, isKey, random } from "./tunnel.mjs";

function projectNames(port) {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(
			`ws://127.0.0.1:${port}/ws?client=client-${randomUUID()}&protocol=151`,
			{ perMessageDeflate: false, maxPayload: 16 * 1024 * 1024 },
		);
		const timer = setTimeout(() => socket.terminate(), 5000);
		socket.on("error", () => socket.terminate());
		socket.on("close", () => {
			clearTimeout(timer);
			reject(new Error("offline"));
		});
		socket.on("open", () =>
			socket.send(JSON.stringify({ id: "m1", method: "project.list", params: {} })),
		);
		socket.on("message", (raw) => {
			try {
				const msg = JSON.parse(raw.toString());
				if (msg.id !== "m1") return;
				resolve(
					msg.result
						.slice(0, 128)
						.map(({ id, name, kind }) => ({ id, name: kind === "chats" ? "Личные чаты" : name })),
				);
				socket.terminate();
			} catch {
				socket.terminate();
			}
		});
	});
}

export function controller({
	root,
	port,
	hostConfig,
	deviceIds,
	devicePath,
	lookup,
	read,
	save,
	audit,
	invite,
	enroll,
	watchDevices,
}) {
	const config = join(root, "host.json"),
		disabled = join(root, "disabled");
	const live = new Map();
	let stop, pair;
	const records = () =>
		deviceIds().map((pin) => {
			const record = read(devicePath(pin));
			if (pin !== record.pin) throw new Error("Invalid device");
			return record;
		});
	function cancel() {
		pair?.ac.abort();
		pair = null;
	}
	function halt() {
		cancel();
		stop?.();
		stop = null;
	}
	function resume() {
		if (!existsSync(config) || existsSync(disabled)) return;
		stop = watchDevices(hostConfig(), port, records, { live });
	}
	resume();
	function snapshot() {
		const devices = records().map((r) => ({
			id: r.pin.slice(0, 12),
			role: r.mobile ? r.role : "browser",
			scope: r.scope,
			expires: r.expires,
			connected: live.has(r.pin),
			direct: r.directPrompts === true,
		}));
		return {
			port,
			relay: existsSync(config) ? read(config).url : "",
			enabled: !!stop,
			devices,
			pair: pair
				? {
						expires: pair.expires,
						status: pair.status,
						qr: pair.status === "scan" ? pair.qr : undefined,
					}
				: null,
		};
	}
	function begin({ role, scope }) {
		if (!stop || pair || records().filter((r) => r.mobile && r.expires > Date.now()).length >= 16)
			throw new Error("Unavailable");
		const permissions = grant(role, scope);
		const cfg = hostConfig(),
			inv = invite(cfg);
		const matrix = qr(0, "M");
		matrix.addData(inv.text, "Byte");
		matrix.make();
		const current = {
			ac: new AbortController(),
			expires: inv.expires,
			status: "scan",
			qr: matrix.createDataURL(5),
		};
		pair = current;
		const confirm = (code, signal, mobile) =>
			new Promise((resolve) => {
				if (!mobile || current !== pair || signal.aborted) return resolve(false);
				current.status = "confirm";
				signal.addEventListener("abort", () => resolve(false), { once: true });
				current.answer = (value) => resolve(value === code);
			});
		void enroll(
			cfg,
			inv,
			confirm,
			(record) => {
				if (current !== pair || !stop || !record.mobile) throw new Error("Cancelled");
				save(devicePath(record.pin), {
					...record,
					...permissions,
					expires: Date.now() + 30 * 86400000,
				});
				audit("paired", record.pin.slice(0, 12));
				current.status = "done";
			},
			current.ac.signal,
		).catch(() => {
			if (current.status !== "done") current.status = "failed";
		});
	}
	async function action(input) {
		const { op, id } = input;
		switch (op) {
			case "state":
				break;
			case "projects":
				return { projects: await projectNames(port) };
			case "configure": {
				const url = endpoint(input.url);
				if (!isKey(input.token)) throw new Error("Invalid token");
				if (!existsSync(config)) {
					if (process.env.CREDENTIALS_DIRECTORY) identity(process.env.CREDENTIALS_DIRECTORY, true);
					else identity(join(root, "host"));
				}
				halt();
				replace(config, { url, token: input.token });
				audit("configured");
				resume();
				break;
			}
			case "disable":
				halt();
				replace(disabled, true);
				audit("disabled");
				break;
			case "enable":
				if (!existsSync(config)) throw new Error("Missing relay");
				if (!stop) {
					rmSync(disabled, { force: true });
					resume();
					audit("enabled");
				}
				break;
			case "invite":
				begin(input);
				break;
			case "cancel":
				cancel();
				break;
			case "confirm":
				if (pair?.status !== "confirm" || !/^[a-f0-9]{12}$/.test(input.code))
					throw new Error("Invalid confirmation");
				pair.status = "saving";
				pair.answer(input.code);
				break;
			case "grant": {
				const path = lookup(id),
					record = read(path);
				if (!record.mobile || !(record.expires > Date.now())) throw new Error("Inactive device");
				replace(path, { ...record, ...grant(input.role, input.scope) });
				live.get(record.pin)?.destroy();
				audit("grant", id);
				break;
			}
			case "revoke": {
				const path = lookup(id);
				const record = read(path);
				unlinkSync(path);
				live.get(record.pin)?.destroy();
				audit("revoked", id);
				break;
			}
			default:
				throw new Error("Unsupported");
		}
		return snapshot();
	}
	return { action, halt };
}

const assets = new Map(
	[
		["/", "panel.html", "text/html"],
		["/panel.css", "panel.css", "text/css"],
		["/panel.js", "panel.js", "text/javascript"],
	].map(([path, name, type]) => [
		path,
		{ type, body: readFileSync(new URL(name, import.meta.url)) },
	]),
);
export function adminServer({ digest, port, action, audit }) {
	if (!isKey(digest)) throw new Error("Invalid admin digest");
	const sessions = new Map();
	let nextTabs = 0;
	const expected = Buffer.from(digest, "hex");
	let attempts = 0,
		windowStart = 0;
	const server = createServer(
		{ maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 8000 },
		async (req, res) => {
			const host = `127.0.0.1:${server.address().port}`;
			res.setHeader("Cache-Control", "no-store");
			res.setHeader("X-Content-Type-Options", "nosniff");
			res.setHeader("Referrer-Policy", "no-referrer");
			res.setHeader(
				"Content-Security-Policy",
				`default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors http://127.0.0.1:${port} http://localhost:${port}`,
			);
			const fail = (status) => res.writeHead(status).end();
			const send = (data) =>
				res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
			if (req.headers.host !== host) return fail(403);
			if (req.url === "/tabs") {
				const origin = req.headers.origin;
				if (origin !== `http://localhost:${port}` && origin !== `http://127.0.0.1:${port}`)
					return fail(403);
				res.setHeader("Access-Control-Allow-Origin", origin);
				res.setHeader("Vary", "Origin");
				if (req.method === "OPTIONS") {
					res.setHeader("Access-Control-Allow-Methods", "POST");
					res.setHeader("Access-Control-Allow-Headers", "Content-Type");
					return fail(204);
				}
				if (req.method !== "POST" || req.headers["content-type"] !== "application/json" ||
					req.headers.authorization || req.headers.cookie) return fail(403);
				if (performance.now() < nextTabs) return fail(429);
				nextTabs = performance.now() + 250;
				try {
					let size = 0;
					const chunks = [];
					for await (const chunk of req) {
						size += chunk.length;
						if (size > 512 * 1024) return fail(413);
						chunks.push(chunk);
					}
					publishTabs(JSON.parse(Buffer.concat(chunks).toString()));
					return fail(204);
				} catch { return fail(400); }
			}
			const asset = assets.get(req.url);
			if (req.method === "GET" && asset)
				return res
					.writeHead(200, { "Content-Type": `${asset.type}; charset=utf-8` })
					.end(asset.body);
			if (
				req.method !== "POST" ||
				req.url !== "/api" ||
				req.headers.origin !== `http://${host}` ||
				req.headers["content-type"] !== "application/json"
			)
				return fail(403);
			try {
				let body = "";
				req.setEncoding("utf8");
				for await (const data of req) {
					body += data;
					if (body.length > 24576) return fail(413);
				}
				const input = JSON.parse(body);
				const now = Date.now();
				for (const [key, expires] of sessions) if (expires <= now) sessions.delete(key);
				if (input.op === "login") {
					if (now - windowStart > 60000) {
						windowStart = now;
						attempts = 0;
					}
					if (++attempts > 10) return fail(429);
					if (
						typeof input.password !== "string" ||
						!timingSafeEqual(expected, Buffer.from(hash(input.password), "hex"))
					) {
						audit("admin_denied");
						return fail(401);
					}
					if (sessions.size >= 8) sessions.delete(sessions.keys().next().value);
					const key = random();
					sessions.set(key, now + 900000);
					audit("admin_login");
					return send({ key });
				}
				const key = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
				if (!sessions.has(key)) return fail(401);
				if (input.op === "logout") {
					sessions.delete(key);
					return send({});
				}
				return send(await action(input));
			} catch {
				return fail(400);
			}
		},
	);
	server.maxConnections = 24;
	server.setTimeout(10000, (s) => s.destroy());
	return server;
}

export function startPanel(options) {
	if (process.env.LISTEN_PID !== String(process.pid) || process.env.LISTEN_FDS !== "1")
		throw new Error("Expected systemd socket");
	const digest = readFileSync("/etc/betterrail-remote/admin.sha256", "utf8").trim();
	const control = controller(options);
	const server = adminServer({ ...options, ...control, digest });
	server.listen({ fd: 3 }, () => {
		const addr = server.address();
		if (addr.address !== "127.0.0.1" || addr.port !== 942) process.exit(1);
	});
}
