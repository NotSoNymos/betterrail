import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Run against a stock live binary and the temporary workspace.list probe built by BetterRail CI.
const home = mkdtempSync(join(tmpdir(), "live-")),
	project = join(home, "project"),
	agent = join(home, ".pi/agent");
const env = {
	PATH: process.env.PATH,
	HOME: home,
	PI_CODING_AGENT_DIR: agent,
	THINKRAIL_DATA_DIR: `${home}/.thinkrail`,
	NO_PROXY: "127.0.0.1,localhost",
};
const A = resolve(process.argv[2]),
	B = resolve(process.argv[3]);
console.log(home);
mkdirSync(agent, { recursive: true });
mkdirSync(project);
Bun.spawnSync(["git", "init", "-q", project]);
Bun.spawnSync([
	"git",
	"-C",
	project,
	"-c",
	"user.name=test",
	"-c",
	"user.email=test@example.invalid",
	"commit",
	"-qm",
	"init",
	"--allow-empty",
]);
let started,
	release,
	calls = 0;
const gate = new Promise((r) => (release = r)),
	start = new Promise((r) => (started = r));
const llm = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(req) {
		if (!req.url.endsWith("/chat/completions")) return Response.json({ data: [] });
		await req.text();
		calls++;
		console.log("model requests", calls);
		return new Response(
			new ReadableStream({
				async start(c) {
					const send = (delta, finish_reason = null) =>
						c.enqueue(
							new TextEncoder().encode(
								`data: ${JSON.stringify({ id: "chatcmpl-local", object: "chat.completion.chunk", created: 1700000000, model: "probe", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
							),
						);
					send({ role: "assistant", content: "BEFORE_" });
					if (calls === 5) started();
					await gate;
					send({ content: "AFTER" });
					send({}, "stop");
					c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
					c.close();
				},
			}),
			{ headers: { "Content-Type": "text/event-stream" } },
		);
	},
});
writeFileSync(
	join(agent, "models.json"),
	JSON.stringify({
		providers: {
			localprobe: {
				baseUrl: `http://127.0.0.1:${llm.port}/v1`,
				api: "openai-completions",
				apiKey: "local-fake",
				models: [{ id: "probe", name: "Probe", contextWindow: 131072, maxTokens: 4096 }],
			},
		},
	}),
);
const temp = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	fetch() {
		return new Response();
	},
});
const port = temp.port;
await temp.stop(true);
const server = Bun.spawn(
	[
		A,
		"--live",
		"--no-open",
		"--host",
		"127.0.0.1",
		"--port",
		String(port),
		"--no-analytics",
		project,
	],
	{ env, stdout: "inherit", stderr: "inherit" },
);
let socket;
try {
	for (let i = 0; i < 100; i++) {
		await Bun.sleep(100);
		try {
			if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break;
		} catch {}
	}
	const projectId = JSON.parse(readFileSync(join(home, ".thinkrail/projects.json")))[0].id;
	socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
	const pending = new Map();
	let seq = 0;
	const received = new Set();
	socket.onmessage = (e) => {
		const d = JSON.parse(e.data);
		if (d.id) pending.get(d.id)?.(d);
		else if (e.data.includes("BEFORE_")) {
			const session = d.data?.sessionId;
			if (session) received.add(session);
		}
	};
	const rpc = (method, params = {}) =>
		new Promise((ok, fail) => {
			const id = String(++seq);
			const t = setTimeout(() => fail(new Error(`${method} timeout`)), 12000);
			pending.set(id, (d) => {
				clearTimeout(t);
				pending.delete(id);
				if (d.ok) ok(d.result);
				else fail(new Error(`${method} ${JSON.stringify(d).slice(0, 340)}`));
			});
			socket.send(JSON.stringify({ id, method, params }));
		});
	await new Promise((ok, fail) => {
		socket.onopen = ok;
		socket.onerror = fail;
	});
	const ctl = (flag) => {
		const r = Bun.spawnSync([B, flag], { env, timeout: 18000 });
		if (r.exitCode) throw new Error(r.stderr.toString().slice(0, 500));
		const meta = JSON.parse(r.stdout.toString());
		console.log(flag, meta.active, meta.pid);
		assert.equal(meta.pid, server.pid);
		return meta;
	};
	const list = async () => (await rpc("workspace.list", { projectId }))[0];
	const workspaceId = (await list()).id;
	const old = ctl("--live-status");
	{
		const model = (await rpc("model.list")).find((m) => m.provider === "localprobe");
		console.log("selected", model?.id);
		assert.ok(model);
		const ids = [];
		for (let i = 0; i < 5; i++)
			ids.push(
				(await rpc("session.create", { workspaceId, model, thinkingLevel: "off" })).sessionId,
			);
		const prompt = Promise.all(
			ids.map((sessionId) => rpc("session.prompt", { sessionId, text: "hello" })),
		);
		await Promise.race([
			start,
			Bun.sleep(15000).then(() => {
				throw new Error("no model call");
			}),
		]);
		for (let n = 0; n < 100 && received.size < 5; n++) await Bun.sleep(40);
		assert.equal(received.size, 5, "streaming did not start in every chat");
		const current = ctl("--takeover");
		assert.notEqual(current.active, old.active);
		assert.equal((await list()).revisionProbe, "second-build");
		const sessions = await rpc("session.list", { workspaceId });
		for (const id of ids) assert.equal(sessions.find((x) => x.sessionId === id).isStreaming, true);
		release();
		await prompt;
		for (let i = 0; i < 80; i++) {
			if (!(await rpc("session.list", { workspaceId })).some((x) => x.isStreaming)) break;
			await Bun.sleep(100);
		}
		for (const sessionId of ids) {
			const { messages } = await rpc("session.getMessages", { sessionId, workspaceId });
			assert.ok(
				JSON.stringify(messages).includes("BEFORE_AFTER"),
				JSON.stringify(messages).slice(-300),
			);
			console.log("single intact answer", sessionId);
		}
		assert.equal(calls, 5);
	}
	assert.equal(ctl("--rollback").active, old.active);
	assert.equal((await list()).revisionProbe, undefined);
	console.log("PASS");
} finally {
	release();
	socket?.close();
	server.kill();
	await server.exited;
	llm.stop(true);
	rmSync(home, { recursive: true, force: true });
}
