import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Script } from "node:vm";

const file = import.meta.resolve("@earendil-works/pi-ai/api/openai-codex-responses");
const source = readFileSync(new URL(file), "utf8");
const start = source.indexOf("function equalWireValue(");
const end = source.indexOf("function requestBodiesMatchExceptInput(", start);
if (start < 0 || end < 0) throw new Error("Check the installed Pi AI Codex continuation patch");
const equal = new Script(
	`(()=>{${source.slice(start, end)}\nreturn responseInputsEqual})()`,
).runInThisContext() as (a: unknown[], b: unknown[]) => boolean;

test("Codex continuation preserves ordered wire equality", () => {
	const input = [
		{ role: "user", content: [{ type: "input_text", text: "ok" }] },
		{ type: "image", url: "data:big" },
		null,
		undefined,
		0,
		-0,
		NaN,
		true,
		false,
		1,
		"1",
		{},
		[],
		{ a: 1, b: 2 },
		{ b: 2, a: 1 },
		{ a: undefined },
		{ toJSON: () => 1 },
	];
	for (const a of input)
		for (const b of input) {
			expect(equal([a], [b])).toBe(JSON.stringify([a]) === JSON.stringify([b]));
		}
	const history = Array.from({ length: 500 }, (_, i) => ({
		type: "message",
		content: [{ text: String(i) }],
	}));
	const next = structuredClone(history);
	expect(equal(history, next)).toBe(true);
	next[499] = { type: "message", content: [{ text: "changed" }] };
	expect(equal(history, next)).toBe(false);
	expect(equal(history, next.slice(1))).toBe(false);
});
