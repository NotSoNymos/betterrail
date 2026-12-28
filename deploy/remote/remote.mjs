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
import { gateway } from "./gateway.mjs";
import { serveMobile } from "./mobile.mjs";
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

const root = process.env.BR_HOME || join(homedir(), ".config", "betterrail-remote");
const file = (...parts) => join(root, ...parts);
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const save = (path, value) =>
	writeFileSync(path, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
const devicePath = (pin) => file("devices", `${pin}.json`);
const deviceIds = () =>
	readdirSync(file("devices"))
		.filter((p) => p.endsWith(".json") && isKey(p.slice(0, -5)))
		.map((p) => p.slice(0, -5));
const hostConfig = () => ({ ...read(file("host.json")), id: identity(file("host")) });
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
export async function enroll(config, inv, confirm, store) {
	const { secret, expires } = inv;
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), Math.max(1, expires - Date.now()));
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
export function watchDevices(config, port, load) {
	const active = new Map();
	function update() {
		let records;
		try {
			records = load();
		} catch {
			records = [];
		}
		for (const [pin, ac] of active)
			if (!records.some((r) => r.pin === pin)) {
				ac.abort();
				active.delete(pin);
			}
		for (const { pin, route, mobile } of records) {
			if (active.has(pin) || !isKey(pin) || !isKey(route)) continue;
			const ac = new AbortController();
			active.set(pin, ac);
			void maintain({ ...config, pin, route, signal: ac.signal }, (socket) =>
				mobile
					? socket.alpnProtocol === "br-mobile/1"
						? serveMobile(socket, port)
						: socket.destroy()
					: serveEngine(socket, port),
			);
		}
	}
	update();
	const timer = setInterval(update, 1000);
	return () => {
		clearInterval(timer);
		for (const ac of active.values()) ac.abort();
	};
}
function portOf(value) {
	const port = Number(value);
	if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
	return port;
}

async function main([cmd, arg, extra]) {
	process.umask(0o077);
	mkdirSync(file("devices"), { recursive: true, mode: 0o700 });
	switch (cmd) {
		case "init": {
			const url = endpoint(arg);
			const token = readFileSync(extra, "utf8").trim();
			if (!isKey(token)) throw new Error("Expected 64 lowercase hex characters");
			identity(file("host"));
			save(file("host.json"), { url, token });
			break;
		}
		case "invite": {
			const config = hostConfig();
			const inv = invite(config);
			const attempt = enroll(
				config,
				inv,
				async (expected, signal, mobile) => {
					const answer = await question(
						`${mobile ? "Mobile: chats and agent control. " : "Full browser access. "}Enter the 12 characters shown on your device to approve: `,
						signal,
					);
					return answer.replaceAll(" ", "") === expected;
				},
				(record) => save(devicePath(record.pin), record),
			);
			console.log("Scan within 60 seconds. Only pair your own device.");
			draw(inv.text);
			if (arg === "--text") console.log(inv.text);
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
			for (const pin of deviceIds()) console.log(code(pin), read(devicePath(pin)).created);
			break;
		case "revoke": {
			const ids = deviceIds().filter((pin) => code(pin) === arg);
			if (ids.length !== 1) throw new Error("Unknown or ambiguous device");
			unlinkSync(devicePath(ids[0]));
			console.log("Revoked.");
			break;
		}
		case "host": {
			const config = hostConfig();
			const port = portOf(arg ?? 24242);
			watchDevices(config, port, () => deviceIds().map((pin) => read(devicePath(pin))));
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
				"Commands: init wss://domain token-file | host [port] | invite [--text] | devices | revoke ID | scan | pair | open [port]",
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
