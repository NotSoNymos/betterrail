import { expect, test } from "bun:test";
import { LoopGuard } from "./loopGuard";

test("identical reads escalate and reset after hold", () => {
	const guard = new LoopGuard();
	const run = (i: number) =>
		guard.observe("read", i % 2 ? { a: 1, b: 2 } : { b: 2, a: 1 }, ["x"], {}, false);
	const results = Array.from({ length: 8 }, (_, i) => run(i));
	expect(results.map((r) => r?.pause)).toEqual([
		undefined,
		undefined,
		false,
		false,
		false,
		false,
		true,
		undefined,
	]);
	expect(results[3]?.compact).toBe(true);
});

test("periodic sequence, changes, waits and isolation", () => {
	const guard = new LoopGuard();
	for (let i = 0; i < 14; i++)
		expect(guard.observe(i % 2 ? "mcpA" : "mcpB", {}, "x", null, false)?.pause ?? false).toBe(
			i === 13,
		);
	for (let i = 0; i < 24; i++) expect(guard.observe("read", {}, i, null, false)).toBeUndefined();
	for (let i = 0; i < 24; i++)
		expect(guard.observe("command_wait", {}, "x", null, false)).toBeUndefined();
	guard.reset();
	expect(guard.observe("read", {}, "x", null, false)).toBeUndefined();
});

test("long compilation polls never accumulate toward a pause, even across a timeout", () => {
	for (const [tool, input] of [
		["job_await", { id: "build" }],
		["mcp__build__job_await", { id: "build" }],
		["mcp__build", { tool: "job_await", args: { id: "build" } }],
		["mcp__build", { tool: "jobAwait", args: { id: "build" } }],
		["mcp__build__get_job_status", { id: "build" }],
		["mcp__build__pipeline.progress", { id: "build" }],
	] as const) {
		const guard = new LoopGuard();
		for (let i = 0; i < 100; i++)
			expect(guard.observe(tool, input, "compiling", {}, i === 50)).toBeUndefined();
		expect(guard.observe(tool, input, "finished", {}, false)).toBeUndefined();
	}
});

test("a poll breaks mixed cycles without exempting ordinary reads or a server named watch", () => {
	const guard = new LoopGuard();
	for (let i = 0; i < 20; i++) {
		expect(guard.observe("read", {}, "same", {}, false)).toBeUndefined();
		expect(guard.observe("mcp__build", { tool: "job_await" }, "same", {}, false)).toBeUndefined();
	}
	for (const tool of ["mcp__watch__read", "todo_list", "mcp__build__get_context"]) {
		const calls = Array.from({ length: 7 }, () =>
			guard.observe(tool, { tool: "job_await" }, "same", {}, false),
		);
		expect(calls.at(-1)?.pause).toBe(true);
	}
});
