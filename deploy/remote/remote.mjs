import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import qrcode from "qrcode-generator";
import { grant, policy } from "./access.mjs";
import { review } from "./approval.mjs";
import { gateway } from "./gateway.mjs";
import { serveMobile } from "./mobile.mjs";
import { logger, projects, replace } from "./security.mjs";
import {
	channel,
	clientMux,
	endpoint,
	hash,
	identity,
	isKey,
	random,
	readProof,
	serveEngine,
} from "./tunnel.mjs";

const runtime = "/run/betterrail-remote";
const root = process.env.BR_HOME || join(homedir(), ".config", "betterrail-remote");
const audit = logger(root);
const file = (...parts) => join(root, ...parts);
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const save = (path, value) =>
	writeFileSync(path, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
const devicePath = (pin) => file("devices", `${pin}.json`);
const deviceIds = () =>
	readdirSync(file("devices"))
		.filter((p) => p.endsWith(".json") && isKey(p.slice(0, -5)))
		.map((p) => p.slice(0, -5));
const hostConfig = () => ({
	...read(file("host.json")),
	id: identity(process.env.CREDENTIALS_DIRECTORY || file("host"), true),
});
const code = (pin) => pin.slice(0, 12);
const routeFor = (secret) => hash(`access:${secret}`);

export function invite({ url, id }, ttl = 60000) {
	const secret = random();
	const expires = Date.now() + ttl;
	return {
		text: `br9:${Buffer.from(JSON.stringify([url, id.pin, secret, expires])).toString("base64url")}`,
		secret,
		expires,
	};
}
export function parse(text) {
	if (!text.startsWith("br9:") || text.length > 2048) throw new Error("Invalid QR");
	const [url, pin, secret, expires] = JSON.parse(Buffer.from(text.slice(4), "base64url"));
	if (
		!isKey(pin) ||
		!isKey(secret) ||
		!Number.isSafeInteger(expires) ||
		expires <= Date.now() ||
		expires > Date.now() + 120000
	)
		throw new Error("Expired or invalid QR");
	return { url: endpoint(url), pin, secret, expires };
}
export async function enroll(config, inv, confirm, store, cancel) {
	const { secret, expires } = inv;
	const ac = new AbortController();
	const abort = () => ac.abort();
	if (cancel?.aborted) throw new Error("Cancelled");
	cancel?.addEventListener("abort", abort, { once: true });
	const timer = setTimeout(abort, Math.max(1, expires - Date.now()));
	try {
		const { socket, peer } = await channel({
			...config,
			pin: undefined,
			route: hash(secret),
			signal: ac.signal,
		});
		await readProof(socket, secret);
		if (
			!(await confirm(code(peer), ac.signal, socket.alpnProtocol === "br-mobile/1")) ||
			socket.destroyed ||
			ac.signal.aborted ||
			Date.now() >= expires
		)
			throw new Error("Not confirmed");
		store({
			mobile: socket.alpnProtocol === "br-mobile/1",
			pin: peer,
			route: routeFor(secret),
			created: new Date().toISOString(),
		});
		socket.write("OK");
		await readProof(socket, "ACK");
	} finally {
		clearTimeout(timer);
		cancel?.removeEventListener("abort", abort);
		ac.abort();
	}
}
export async function accept(inv, id, ca) {
	const { url, pin, secret, expires } = inv;
	const { socket } = await channel({
		url,
		id,
		ca,
		pin,
		route: hash(secret),
		signal: AbortSignal.timeout(Math.max(1, expires - Date.now())),
	});
	socket.write(secret);
	await readProof(socket, "OK");
	socket.end("ACK");
	return { url, pin, route: routeFor(secret) };
}
function draw(text) {
	const qr = qrcode(0, "M");
	qr.addData(text, "Byte");
	qr.make();
	const n = qr.getModuleCount();
	const dark = (y, x) => x >= 0 && y >= 0 && x < n && y < n && qr.isDark(y, x);
	for (let y = -4; y < n + 4; y += 2) {
		let line = "";
		for (let x = -4; x < n + 4; x++)
			line += dark(y, x) ? (dark(y + 1, x) ? " " : "▄") : dark(y + 1, x) ? "▀" : "█";
		console.log(`\x1b[97;40m${line}\x1b[0m`);
	}
}
async function question(prompt, signal) {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return (await rl.question(prompt, { signal })).trim();
	} finally {
		rl.close();
	}
}
export async function maintain(options, connected) {
	let backoff = 500;
	const { signal } = options;
	while (!signal.aborted) {
		let socket;
		try {
			socket = (await channel(options)).socket;
			if (signal.aborted || socket.destroyed) break;
			connected(socket);
			backoff = 500;
			await once(socket, "close");
		} catch {
			if (!signal.aborted && backoff === 500) console.error("Remote unavailable. Retrying…");
		} finally {
			socket?.destroy();
		}
		await delay(backoff + Math.random() * 300, undefined, { signal }).catch(() => {});
		backoff = Math.min(backoff * 2, 15000);
	}
}
export function watchDevices(
	config,
	port,
	load,
	{ browser = false, log = audit, live = new Map() } = {},
) {
	const active = new Map();
	function update() {
		let records;
		try {
			records = load()
				.filter((r) => {
					if (
						!isKey(r.pin) ||
						!isKey(r.route) ||
						!Number.isSafeInteger(r.expires) ||
						r.expires <= Date.now()
					)
						return false;
					if (r.mobile === false) return browser && r.fullAccess === true;
					if (r.mobile !== true) return false;
					try {
						policy(r.role, r.scope);
						return true;
					} catch {
						return false;
					}
				})
				.slice(0, 16);
		} catch {
			records = [];
		}
		for (const [pin, { ac, key }] of active) {
			if (!records.some((r) => r.pin === pin && JSON.stringify(r) === key)) {
				ac.abort();
				live.get(pin)?.destroy();
				live.delete(pin);
				active.delete(pin);
				log("closed_policy", code(pin));
			}
		}
		for (const record of records) {
			const { pin, route, mobile } = record;
			if (active.has(pin)) continue;
			const ac = new AbortController();
			active.set(pin, { ac, key: JSON.stringify(record) });
			// Keep the burst budget across transport reconnects for this grant.
			let tokens = 5,
				last = performance.now();
			function allowPrompt() {
				const now = performance.now();
				tokens = Math.min(5, tokens + (now - last) / 1000);
				last = now;
				if (tokens < 1) return false;
				tokens--;
				return true;
			}
			void maintain({ ...config, pin, route, signal: ac.signal }, (socket) => {
				if (record.expires <= Date.now() || mobile !== (socket.alpnProtocol === "br-mobile/1"))
					return socket.destroy();
				const timer = setTimeout(
					() => socket.destroy(),
					Math.min(3600000, record.expires - Date.now()),
				).unref();
				live.set(pin, socket);
				socket.once("close", () => {
					if (live.get(pin) === socket) live.delete(pin);
					clearTimeout(timer);
					log("disconnected", code(pin));
				});
				log(mobile ? "connected" : "full_browser", code(pin));
				if (mobile) serveMobile(socket, port, record, { root: runtime, audit: log, allowPrompt });
				else serveEngine(socket, port);
			});
		}
	}
	update();
	const timer = setInterval(update, 1000);
	return () => {
		clearInterval(timer);
		for (const { ac } of active.values()) ac.abort();
		for (const socket of live.values()) socket.destroy();
		live.clear();
	};
}
function lookup(id) {
	const pins = deviceIds().filter((pin) => code(pin) === id);
	if (pins.length !== 1) throw new Error("Unknown device");
	return devicePath(pins[0]);
}
function portOf(value) {
	const port = Number(value);
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
	return port;
}

async function main([cmd, arg, extra, scope]) {
	process.umask(0o077);
	mkdirSync(file("devices"), { recursive: true, mode: 0o700 });
	switch (cmd) {
		case "init": {
			const url = endpoint(arg);
			const token = readFileSync(extra === "/dev/stdin" ? 0 : extra, "utf8").trim();
			if (!isKey(token)) throw new Error("Expected 64 lowercase hex characters");
			identity(file("host"));
			save(file("host.json"), { url, token });
			break;
		}
		case "projects":
			projects(portOf(arg ?? 24242));
			break;
		case "rotate": {
			const token = readFileSync(arg === "/dev/stdin" ? 0 : arg, "utf8").trim();
			if (!isKey(token)) throw new Error("Invalid token");
			replace(file("host.json"), { url: read(file("host.json")).url, token });
			audit("rotated");
			console.log("Restart the host and recreate the relay.");
			break;
		}
		case "approve":
			lookup(arg);
			await review(runtime, arg, question);
			break;
		case "grant": {
			const path = lookup(arg),
				r = read(path);
			if (!r.mobile || !(r.expires > Date.now())) throw new Error("Pair again");
			replace(path, { ...r, ...grant(extra, scope) });
			audit("grant", arg);
			break;
		}
		case "revoke-all":
			for (const pin of deviceIds()) unlinkSync(devicePath(pin));
			audit("revoked_all");
			break;
		case "invite-browser":
		case "invite": {
			const browser = cmd === "invite-browser";
			const permissions = browser
				? { fullAccess: true }
				: grant(extra ? arg : "viewer", extra ?? arg);
			console.log("Grant:", permissions);
			if (permissions.directPrompts)
				console.log("Developer can send agent prompts without further confirmation on this PC.");

			const config = hostConfig();
			const inv = invite(config);
			const attempt = enroll(
				config,
				inv,
				async (expected, signal, mobile) => {
					if (mobile === browser) return false;
					const answer = await question(
						`${mobile ? "Mobile. " : "Full browser access. "}Enter the 12 characters shown on your device to approve: `,
						signal,
					);
					return answer.replaceAll(" ", "") === expected;
				},
				(record) => {
					save(devicePath(record.pin), {
						...record,
						...permissions,
						expires: Date.now() + (browser ? 3600000 : 30 * 86400000),
					});
					audit("paired", code(record.pin));
				},
			);
			console.log("Scan within 60 seconds. Only pair your own device.");
			draw(inv.text);
			if (scope === "--text" || (browser && arg === "--text")) console.log(inv.text);
			await attempt;
			console.log("Device approved.");
			break;
		}
		case "scan": {
			if (existsSync(file("client.json"))) throw new Error("Already paired");
			const id = identity(file("client"));
			const { scan } = await import("./scan.mjs");
			await scan(code(id.pin), async (raw) =>
				save(file("client.json"), await accept(parse(raw), id)),
			);
			break;
		}
		case "pair": {
			if (existsSync(file("client.json")))
				throw new Error("Already paired. Use a separate BR_HOME for a different host.");
			const id = identity(file("client"));
			const raw = process.stdin.isTTY
				? await question("Scan or paste invitation: ")
				: readFileSync(0, "utf8").trim();
			const inv = parse(raw);
			console.log(`Relay: ${inv.url}\nConfirm on your PC: ${code(id.pin)}`);
			save(file("client.json"), await accept(inv, id));
			console.log("Paired. Run node remote.mjs open");
			break;
		}
		case "devices":
			for (const pin of deviceIds()) {
				const { created, role, scope, directPrompts, expires, fullAccess } = read(devicePath(pin));
				console.log(
					code(pin),
					JSON.stringify({
						created,
						role,
						scope,
						directPrompts: directPrompts === true,
						fullAccess,
						until: expires ? new Date(expires) : "disabled",
					}),
				);
			}
			break;
		case "revoke": {
			const ids = deviceIds().filter((pin) => code(pin) === arg);
			if (ids.length !== 1) throw new Error("Unknown or ambiguous device");
			unlinkSync(devicePath(ids[0]));
			audit("revoked", arg);
			console.log("Revoked.");
			break;
		}
		case "panel": {
			const { startPanel } = await import("./panel.mjs");
			startPanel({
				root,
				port: portOf(arg ?? 24242),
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
			});
			break;
		}
		case "host": {
			if (existsSync(file("disabled"))) throw new Error("Remote disabled");
			const config = hostConfig();
			const port = portOf(arg ?? 24242);
			watchDevices(
				config,
				port,
				() =>
					deviceIds()
						.map((pin) => read(devicePath(pin)))
						.filter(
							(r) =>
								r.mobile === false ||
								deviceIds().filter((id) => code(id) === code(r.pin)).length === 1,
						),
				{ browser: extra === "--allow-browser" },
			);
			console.log(`Forwarding approved devices only to 127.0.0.1:${port}`);
			break;
		}
		case "open": {
			const config = read(file("client.json"));
			if (!isKey(config.pin) || !isKey(config.route)) throw new Error("Invalid device profile");
			const id = identity(file("client"));
			let mux;
			const { server, entry } = gateway(() => mux);
			server.listen(portOf(arg ?? 24243), "127.0.0.1");
			await once(server, "listening");
			let first = true;
			await maintain({ ...config, id, signal: new AbortController().signal }, (socket) => {
				mux = clientMux(socket);
				if (first) console.log(`http://127.0.0.1:${server.address().port}/_br_open#${entry}`);
				else console.log("Reconnected.");
				first = false;
			});
			break;
		}
		default:
			throw new Error(
				"Commands: init wss://domain token-file | host [port] | projects [port] | invite [role] scope | devices | grant ID role scope | approve ID | rotate token-file | revoke-all | revoke ID | scan | pair | open [port]",
			);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).catch((err) => {
		console.error(
			"Remote:",
			err.code || "Check config, invitation, confirmation and connectivity.",
		);
		process.exitCode = 1;
	});
}
