import { expect, test } from "bun:test";
import { LoopGuard } from "./loopGuard";

test("identical todo_list calls escalate and reset after hold", () => {
	const guard = new LoopGuard();
	const run = (i: number) =>
		guard.observe("todo_list", i % 2 ? { a: 1, b: 2 } : { b: 2, a: 1 }, ["x"], {}, false);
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

test("only consecutive todo_list results count, regardless of other tool names or arguments", () => {
	const guard = new LoopGuard();
	for (const tool of [
		"read",
		"grep",
		"ls",
		"find",
		"todo_move",
		"job_await",
		"mcp__server__todo_list",
		"custom",
	]) {
		for (let i = 0; i < 100; i++)
			expect(guard.observe(tool, { tool: "todo_list" }, "same", {}, false)).toBeUndefined();
		for (let i = 0; i < 20; i++) {
			for (const name of ["todo_list", "todo_list", tool])
				expect(guard.observe(name, {}, "same", {}, false)).toBeUndefined();
		}
	}
});

test("changes in arguments or results and explicit resets break the streak", () => {
	const guard = new LoopGuard();
	for (let i = 0; i < 20; i++) {
		for (const [arg, result] of [
			[0, 0],
			[0, 0],
			[1, 0],
			[1, 0],
			[1, 1],
			[1, 1],
		]) {
			expect(guard.observe("todo_list", { arg }, result, {}, false)).toBeUndefined();
		}
		guard.reset();
	}
});
