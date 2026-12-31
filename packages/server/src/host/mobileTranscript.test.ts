import { expect, test } from "bun:test";
import type { TranscriptMessage } from "@thinkrail/contracts";
import { latestMockup, mobileSlice } from "./mobileTranscript";

function result(path: string, body = "ok", isError = false): TranscriptMessage {
	return {
		role: "toolResult",
		toolCallId: "a",
		toolName: "visualize",
		content: [{ type: "text", text: body }],
		details: { type: "file", path, before: "old.html" },
		isError,
		timestamp: 1,
	};
}
test("a transcript larger than the local websocket cap stays small", () => {
	const rows = Array(70).fill(result("demo.html", "x".repeat(1024 * 1024)));
	expect(Buffer.byteLength(JSON.stringify(rows))).toBeGreaterThan(64 * 1024 * 1024);
	const slice = mobileSlice(rows, 0);
	expect(slice.mobileRows.length).toBe(70);
	expect(Buffer.byteLength(JSON.stringify(slice))).toBeLessThan(160 * 1024);
});
test("compact slices resume at the next row", () => {
	const rows = Array.from({ length: 110 }, (_, i) => ({
		role: "user" as const,
		timestamp: i,
		content: String(i) + "y".repeat(47000),
	}));
	const first = mobileSlice(rows, 0);
	expect(first.mobileNext).toBe(first.mobileRows.length);
	const second = mobileSlice(rows, first.mobileRows.length);
	expect(second.mobileNext).toBeUndefined();
	expect([...first.mobileRows, ...second.mobileRows].map((r) => r.content)).toEqual(
		rows.map((r) => r.content),
	);
	expect(() => mobileSlice(rows, -1)).toThrow();
});
test("only latest successful workspace mockup is advertised", () => {
	expect(
		latestMockup([result("old.html"), result("new.svg"), result("failed.html", "", true)]),
	).toEqual({ path: "new.svg", title: "new.svg", svg: true });
	for (const path of [
		"../out.html",
		"/tmp/demo.html",
		"a/../demo.svg",
		"https://example.com/a.html",
		".git/demo.html",
		"a.txt",
	])
		expect(latestMockup([result(path)])).toBeUndefined();
});
