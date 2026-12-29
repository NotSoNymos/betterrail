import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { gateway } from "./gateway.mjs";

if (!process.env.BR_RELAY_DIR)
	throw new Error("Set BR_RELAY_DIR to a trusted betterrail-relay checkout");
const source = (name) => pathToFileURL(resolve(process.env.BR_RELAY_DIR, name)).href;
const { relay } = await import(source("relay.mjs"));
const { edge } = await import(source("edge.mjs"));

import { channel, clientMux, identity, random, serveEngine } from "./tunnel.mjs";

async function listen(server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	return server.address().port;
}
async function fixture(t) {
	const dir = mkdtempSync(`${tmpdir()}/br-`);
	const token = random(),
		route = random();
	execFileSync(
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
			"1",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=IP:127.0.0.1,DNS:relay.internal",
			"-keyout",
			`${dir}/key`,
			"-out",
			`${dir}/ca`,
		],
		{ stdio: "ignore" },
	);
	const ca = readFileSync(`${dir}/ca`);
	const router = relay(token);
	const outer = https.createServer({ key: readFileSync(`${dir}/key`), cert: ca });
	const transit = [];
	outer.on("upgrade", (req, socket, head) => {
		socket.on("data", (chunk) => transit.push(Buffer.from(chunk)));
		router.emit("upgrade", req, socket, head);
	});
	const url = `wss://127.0.0.1:${await listen(outer)}`;
	const host = identity(`${dir}/host`),
		client = identity(`${dir}/client`);
	const ac = new AbortController();
	const opts = { url, ca, route, signal: ac.signal };
	t.after(() => {
		ac.abort();
		outer.close();
		router.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return {
		transit,
		h: { ...opts, id: host, token, pin: client.pin },
		c: { ...opts, id: client, pin: host.pin },
		dir,
		ac,
	};
}
test("real HTTPS relay, TLS pins, browser HTTP and WebSocket", { timeout: 10000 }, async (t) => {
	const { h, c, transit } = await fixture(t);
	const engine = http.createServer((_req, res) => {
		if (_req.url === "/large") return res.end(Buffer.alloc(1024 * 1024, 65));
		if (_req.method === "POST") return _req.pipe(res);
		res.end("private message");
	});
	const wss = new WebSocketServer({ server: engine });
	wss.on("connection", (ws) => ws.on("message", (data) => ws.send(data.toString())));
	const port = await listen(engine);
	t.after(() => engine.close());
	const [a, b] = await Promise.all([channel(h), channel(c)]);
	serveEngine(a.socket, port);
	const mux = clientMux(b.socket);
	const { server, entry } = gateway(() => mux);
	const origin = `http://127.0.0.1:${await listen(server)}`;
	t.after(() => {
		server.close();
		mux.destroy();
	});
	assert.equal((await fetch(origin)).status, 403);
	const r = await fetch(`${origin}/_br_unlock`, {
		method: "POST",
		headers: { origin, "x-remote-key": entry },
	});
	const cookie = r.headers.get("set-cookie").split(";")[0];
	assert.equal(
		(await fetch(origin, { headers: { cookie, origin: "https://example.org" } })).status,
		403,
	);
	assert.equal(await (await fetch(origin, { headers: { cookie } })).text(), "private message");
	assert.equal(
		(
			await fetch(`${origin}/_br_unlock`, {
				method: "POST",
				headers: { origin, "x-remote-key": entry },
			})
		).status,
		403,
	);
	assert.equal(
		await (
			await fetch(origin, { method: "POST", headers: { cookie, origin }, body: "private upload" })
		).text(),
		"private upload",
	);
	await Promise.all(
		Array.from({ length: 4 }, async () =>
			assert.equal(
				(await (await fetch(`${origin}/large`, { headers: { cookie } })).arrayBuffer()).byteLength,
				1024 * 1024,
			),
		),
	);
	const ws = new WebSocket(origin, { headers: { cookie, origin } });
	await once(ws, "open");
	ws.send("hello");
	assert.equal((await once(ws, "message"))[0].toString(), "hello");
	ws.terminate();
	const visible = Buffer.concat(transit);
	assert.ok(visible.length > 4000000);
	for (const marker of ["private message", "private upload", cookie, "AAAAAAAAAAAAAAAAAAAAAAAAA"])
		assert.equal(visible.includes(Buffer.from(marker)), false);
});

import { setTimeout as delay } from "node:timers/promises";
import { accept, enroll, invite, parse, watchDevices } from "./remote.mjs";

test("pair, reject replay and revoke a live session", { timeout: 8000 }, async (t) => {
	const { h, c } = await fixture(t);
	const qr = invite(h);
	assert.throws(() => parse(invite(h, -10).text));
	const devices = [];
	const enrollment = enroll(
		h,
		qr,
		async (value) => value === c.id.pin.slice(0, 12),
		(record) => devices.push(record),
	);
	await delay(50);
	const client = await accept(parse(qr.text), c.id, c.ca);
	await enrollment;
	assert.equal(devices.length, 1);
	await assert.rejects(accept(parse(qr.text), c.id, c.ca));
	devices[0].fullAccess = true;
	devices[0].expires = Date.now() + 5000;
	const stop = watchDevices(h, 24242, () => devices, { browser: true, log: () => {} });
	t.after(stop);
	await delay(80);
	const active = (await channel({ ...c, ...client })).socket;
	const closed = once(active, "close");
	devices.length = 0;
	await closed;
});
test("unapproved device and wrong host pin are rejected", { timeout: 6000 }, async (t) => {
	const { h, c } = await fixture(t);
	await assert.rejects(channel({ ...h, token: random() }));
	const badHost = channel(h);
	const rejectClient = channel({ ...c, pin: random() });
	await Promise.all([badHost.catch(() => {}), assert.rejects(rejectClient)]);
	const route = random();
	await Promise.all([
		assert.rejects(channel({ ...h, route, pin: random() })),
		channel({ ...c, route }).catch(() => {}),
	]);
});
test("mistyped confirmation cannot register a client", { timeout: 6000 }, async (t) => {
	const { h, c } = await fixture(t);
	const qr = invite(h);
	let saved = false;
	const enrollment = assert.rejects(
		enroll(
			h,
			qr,
			async () => false,
			() => {
				saved = true;
			},
		),
	);
	await delay(60);
	await Promise.all([enrollment, assert.rejects(accept(parse(qr.text), c.id, c.ca))]);
	assert.equal(saved, false);
});

test("LAN edge verifies the upstream certificate before passing HTTP", {
	timeout: 6000,
}, async (t) => {
	const { dir, h } = await fixture(t);
	const lan = relay(h.token, {
		key: readFileSync(`${dir}/key`),
		cert: h.ca,
		minVersion: "TLSv1.3",
	});
	const port = await listen(lan);
	t.after(() => lan.close());
	const good = edge("127.0.0.1", h.ca, port);
	const wrong = edge("127.0.0.1", h.id.cert, port);
	t.after(() => {
		good.close();
		wrong.close();
	});
	assert.equal((await fetch(`http://127.0.0.1:${await listen(good)}/healthz`)).status, 204);
	await assert.rejects(fetch(`http://127.0.0.1:${await listen(wrong)}/healthz`));
});

for (const role of ["viewer", "operator", "developer"]) {
	const directPrompts = role === "developer";
	test(`mobile ${role}: scoped RPCs and unattended prompt policy`, {
		timeout: 8000,
	}, async (t) => {
		const { h, c } = await fixture(t);
		const engine = http.createServer();
		const wss = new WebSocketServer({ server: engine });
		const calls = [];
		const prompts = [];
		const responses = [];
		wss.on("connection", (ws) => {
			ws.send(
				JSON.stringify({
					channel: "server.welcome",
					data: { protocolVersion: 151, config: { private: true } },
				}),
			);
			ws.on("message", (raw) => {
				const msg = JSON.parse(raw.toString());
				if (!msg.method) return;
				calls.push(msg.method);
				if (msg.method === "session.prompt") prompts.push(msg.params);
				if (msg.method === "session.respondToTool") {
					responses.push(msg.params);
					ws.send(JSON.stringify({ id: msg.id, ok: true, result: { ok: true } }));
					return;
				}
				ws.send(
					JSON.stringify({
						id: msg.id,
						ok: true,
						result:
							msg.method === "session.prompt"
								? { ok: true }
								: msg.method === "project.list"
									? [{ id: "p" }, { id: "other" }]
									: msg.method === "workspace.list"
										? [{ id: "w", projectId: "p" }]
										: msg.method === "session.list"
											? [{ sessionId: "example", workspaceId: "w" }]
											: {
													summary: {
														sessionId: "example",
														workspaceId: "w",
														state: { needsInput: { kind: "tool-response", toolCallId: "q" } },
													},
													messages: [
														{
															role: "assistant",
															content: [
																{ type: "text", text: "hello" },
																{
																	type: "toolCall",
																	name: "ask_user_question",
																	id: "q",
																	arguments: {
																		questions: [{ question: "Pick", options: [{ label: "A" }] }],
																	},
																},
															],
														},
													],
												},
					}),
				);
			});
		});
		const port = await listen(engine);
		t.after(() => engine.close());
		const expiry = Date.now() + 60000;
		const stop = watchDevices(
			h,
			port,
			() => [
				{
					route: h.route,
					pin: c.id.pin,
					mobile: true,
					role,
					directPrompts,
					scope: "p",
					expires: expiry,
				},
			],
			{ log: () => {} },
		);
		t.after(stop);
		await delay(80);
		const { socket } = await channel({ ...c, mobile: true });
		function send(id, method, fields = {}) {
			const payload = Buffer.from(
				JSON.stringify({
					id,
					method,
					params: { sessionId: "example", projectId: "p", workspaceId: "w", ...fields },
				}),
			);
			const header = Buffer.alloc(4);
			header.writeUInt32BE(payload.length);
			socket.write(header);
			socket.write(payload);
		}
		async function take(n) {
			let value = socket.read(n);
			while (!value) {
				await once(socket, "readable");
				value = socket.read(n);
			}
			return value;
		}
		async function read() {
			return JSON.parse((await take((await take(4)).readUInt32BE())).toString());
		}
		assert.deepEqual((await read()).data, {
			protocolVersion: 151,
			security: 2,
			role,
			directPrompts,
			allProjects: false,
		});
		send("m3", "session.getMessages");
		assert.equal((await read()).ok, false);
		send("m4", "project.list");
		assert.deepEqual((await read()).result, [{ id: "p" }]);
		send("m5", "workspace.list");
		await read();
		send("m6", "session.list");
		await read();
		send("m7", "session.nudge", { text: "test", workspaceId: "hidden" });
		assert.equal((await read()).ok, false);
		send("m88", "session.nudge", { text: "[thinkrail:todo-nudge] test" });
		assert.equal((await read()).ok, false);
		send("m1", "session.getMessages");
		const page = (await read()).result;
		assert.equal(page.messages[0].content, "hello\n↳ ask_user_question");
		assert.equal(!!page.ask, directPrompts);
		const pick = {
			toolCallId: "q",
			cancelled: false,
			answers: [{ selected: [0], custom: "", reason: "", notes: "" }],
		};
		send("m51", "ask.answer", { ...pick, workspaceId: "hidden" });
		assert.equal((await read()).ok, false);
		send("m52", "ask.answer", { ...pick, toolCallId: "stale" });
		assert.equal((await read()).ok, false);
		send("m53", "ask.answer", pick);
		assert.equal((await read()).ok, directPrompts);
		send("m54", "ask.answer", pick);
		assert.equal((await read()).ok, false);
		assert.equal(responses.length, directPrompts ? 1 : 0);
		if (directPrompts) assert.equal(responses[0].response.answers[0].answer, "A");
		for (let i = 0; i < 2; i++) {
			send(`m${10 + i}`, "session.nudge", { text: `hello${i}`, extra: "ignored" });
			const response = await read();
			assert.equal(response.ok, directPrompts);
			if (directPrompts) assert.equal(response.result.disposition, "accepted");
		}
		assert.deepEqual(
			prompts,
			directPrompts ? [0, 1].map((i) => ({ sessionId: "example", text: `hello${i}` })) : [],
		);
		const closed = once(socket, "close");
		send("m2", "terminal.create");
		await closed;
		assert.deepEqual(calls, [
			"project.list",
			"workspace.list",
			"session.list",
			"session.getMessages",
			...(directPrompts ? ["session.respondToTool", "session.prompt", "session.prompt"] : []),
		]);
	});
}
