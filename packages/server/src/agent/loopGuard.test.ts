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
