import { expect, test } from "bun:test";
import { type Model, normalizeContext } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { codexAdmissionSnapshot, createCodexAdmission } from "./codexAdmission";

const large = 32 * 1024 * 1024 + 1;

test("two large streams at a time, FIFO across five agents with a bypass at 32 MiB", async () => {
	const gate = createCodexAdmission();
	const [first, second] = await Promise.all([gate.begin(large), gate.begin(large)]);
	const order: number[] = [];
	async function enqueue(id: number) {
		const lease = await gate.begin(large);
		order.push(id);
		return lease;
	}
	const third = enqueue(3);
	const fourth = enqueue(4);
	const fifth = enqueue(5);
	const small = await gate.begin(large - 1);
	small.release();
	expect(gate.snapshot()).toMatchObject({ activeLarge: 2, waitingLarge: 3, queued: 3 });
	second.release();
	second.release();
	const next = await third;
	expect(order).toEqual([3]);
	first.release();
	(await fourth).release();
	(await fifth).release();
	next.release();
	expect(order).toEqual([3, 4, 5]);
	expect(gate.snapshot()).toMatchObject({ activeLarge: 0, waitingLarge: 0 });
});

test("cancel removes a waiter, capacity and wait time are bounded", async () => {
	const gate = createCodexAdmission({ waitMs: 50 });
	const first = await gate.begin(large);
	const second = await gate.begin(large);
	const controller = new AbortController();
	const pending = gate.begin(large, controller.signal);
	const rest = Promise.allSettled(Array.from({ length: 7 }, () => gate.begin(large)));
	await expect(gate.begin(large)).rejects.toThrow("queue is full");
	controller.abort();
	await expect(pending).rejects.toThrow("aborted");
	expect(gate.snapshot().waitingLarge).toBe(7);
	for (const outcome of await rest) {
		expect(outcome.status).toBe("rejected");
		if (outcome.status === "rejected") expect(outcome.reason.message).toContain("wait expired");
	}
	first.release();
	second.release();
	expect(gate.snapshot()).toMatchObject({
		cancelled: 1,
		timedOut: 7,
		rejected: 1,
		waitingLarge: 0,
	});
});

test("yield while backing off, rejoin behind other agents and bound retries", async () => {
	const waits: number[] = [];
	const gate = createCodexAdmission({
		delay: async (ms) => {
			waits.push(ms);
		},
	});
	const lease = await gate.begin(large);
	const second = await gate.begin(large);
	const third = gate.begin(large);
	const retry = lease.retry(1700);
	const other = await third;
	expect(gate.snapshot()).toMatchObject({ activeLarge: 2, waitingLarge: 1 });
	second.release();
	expect(await retry).toBe(true);
	other.release();
	for (let i = 1; i < 4; i++) expect(await lease.retry()).toBe(true);
	expect(await lease.retry()).toBe(false);
	lease.release();
	expect(waits[0]).toBe(1700);
	for (let i = 1; i < 4; i++) {
		expect(waits[i]).toBeGreaterThanOrEqual(1000 * 2 ** i);
		expect(waits[i]).toBeLessThan(1000 * 2 ** i + 250);
	}
	expect(gate.snapshot()).toMatchObject({ busy: 5, retries: 4, exhausted: 1, activeLarge: 0 });
});

test("abort during backoff does not reacquire a slot", async () => {
	const gate = createCodexAdmission();
	const controller = new AbortController();
	const lease = await gate.begin(large, controller.signal);
	const retry = lease.retry();
	expect(gate.snapshot().activeLarge).toBe(0);
	controller.abort();
	await expect(retry).rejects.toThrow("aborted");
	lease.release();
	expect(gate.snapshot()).toMatchObject({ cancelled: 1, retries: 0, activeLarge: 0 });
});

const model: Model<"openai-codex-responses"> = {
	id: "dummy",
	name: "dummy",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "http://127.0.0.1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 131072,
	maxTokens: 4096,
};
const apiKey =
	"a." +
	Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } }),
	).toString("base64url") +
	".b";
const context = normalizeContext({ messages: [{ role: "user", content: "test", timestamp: 0 }] });
const busy = {
	type: "request_body_busy",
	stage: "decode",
	message: "large decoded request budget is busy; retry after an active request finishes",
};
const refused = { type: "error", status: 503, error: busy };
const completed = {
	type: "response.completed",
	response: { id: "local", status: "completed", output: [] },
};

async function websocket(messages: unknown[]) {
	let requests = 0;
	let fallback = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, s) {
			if (s.upgrade(request)) return;
			fallback++;
			return new Response("unexpected fallback", { status: 400 });
		},
		websocket: {
			message(socket) {
				requests++;
				for (const event of requests === 1 ? messages : [completed])
					socket.send(JSON.stringify(event));
			},
		},
	});
	try {
		const response = stream({ ...model, baseUrl: String(server.url) }, context, {
			apiKey,
			transport: "auto",
			signal: AbortSignal.timeout(4500),
		});
		const events: string[] = [];
		for await (const event of response) events.push(event.type);
		return { requests, fallback, events, result: await response.result() };
	} finally {
		server.stop(true);
	}
}

test("initial WebSocket decode refusal retries on WebSocket with one start and done", async () => {
	const before = codexAdmissionSnapshot();
	const result = await websocket([refused]);
	expect(result).toMatchObject({ requests: 2, fallback: 0, events: ["start", "done"] });
	expect(codexAdmissionSnapshot()).toMatchObject({ activeLarge: 0, retries: before.retries + 1 });
});

test("never replay after a tool event or for a lookalike refusal", async () => {
	for (const messages of [
		[
			{ type: "response.created", response: { id: "started" } },
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { type: "function_call", name: "edit", id: "call1", call_id: "tool1", arguments: "" },
			},
			refused,
		],
		[{ ...refused, status: 429 }],
		[{ ...refused, error: { ...busy, stage: "send" } }],
		[{ ...refused, error: { message: busy.message } }],
	]) {
		const result = await websocket(messages);
		expect(result).toMatchObject({ requests: 1, fallback: 0, result: { stopReason: "error" } });
		expect(result.result.errorMessage).toContain(busy.message);
		if (messages.length > 1) expect(result.events).toContain("toolcall_start");
	}
});

async function sse(retryAfter: string, maxRetries: number) {
	let requests = 0;
	const respond = async () => {
		requests++;
		if (requests === 1)
			return Response.json(
				{ error: busy },
				{ status: 503, headers: { "Retry-After": retryAfter } },
			);
		return new Response(`data: ${JSON.stringify(completed)}\n\n`, {
			headers: { "Content-Type": "text/event-stream" },
		});
	};
	const result = await stream(model, context, {
		apiKey,
		transport: "sse",
		maxRetries,
		fetch: Object.assign(respond, { preconnect: globalThis.fetch.preconnect }),
	}).result();
	return { result, requests };
}

test("HTTP 503 decode admission is independent of generic retries and respects Retry-After", async () => {
	expect(await sse("1", 0)).toMatchObject({ requests: 2, result: { stopReason: "stop" } });
	expect(await sse("3600", 3)).toMatchObject({ requests: 1, result: { stopReason: "error" } });
});
