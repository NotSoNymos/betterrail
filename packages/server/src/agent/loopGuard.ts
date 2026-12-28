import { createHash } from "node:crypto";

function digest(value: unknown): string | undefined {
	try {
		const json = JSON.stringify(value, (_key, v: unknown) =>
			v && typeof v === "object" && !Array.isArray(v)
				? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
				: v,
		);
		return createHash("sha256").update(json).digest("hex");
	} catch {
		return undefined;
	}
}

function waitOperation(tool: string, input: unknown): boolean {
	const proxy = /^mcp(?:__[^\s]+)?$/i.test(tool) && !tool.match(/^mcp__.+?__.+/i);
	const operation =
		proxy && input && typeof input === "object" && "tool" in input && typeof input.tool === "string"
			? input.tool
			: tool.replace(/^mcp__.+?__/i, "");
	const words = operation
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/);
	if (words.some((word) => ["wait", "await", "poll", "sleep", "watch"].includes(word))) return true;
	return (
		words.some((word) => ["status", "progress", "state"].includes(word)) &&
		words.some((word) =>
			[
				"job",
				"build",
				"task",
				"run",
				"process",
				"workflow",
				"pipeline",
				"operation",
				"command",
				"compilation",
			].includes(word),
		)
	);
}

export class LoopGuard {
	private readonly history: string[] = [];

	reset() {
		this.history.length = 0;
	}

	observe(tool: string, input: unknown, content: unknown, details: unknown, failed: boolean) {
		const key = waitOperation(tool, input)
			? undefined
			: digest([tool, input, content, details, failed]);
		if (!key) {
			this.reset();
			return;
		}
		const h = this.history;
		h.push(key);
		if (h.length > 56) h.shift();
		for (let width = 1; width <= 8 && width * 3 <= h.length; width++) {
			let length = width;
			while (length < h.length && h.at(-length - 1) === h.at(-length - 1 + width)) length++;
			const repeats = Math.floor(length / width);
			if (repeats < 3) continue;
			const pause = repeats >= 7;
			if (pause) this.reset();
			return {
				pause,
				compact: repeats >= 4 && !failed && /^(todo_list|read|grep|find|ls)$/.test(tool),
				text: `[BetterRail] ${repeats} identical cycles of ${width} tool call(s). ${pause ? "Paused. After resume change strategy or report the blocker." : repeats >= 5 ? "Stop repeating this sequence. Change strategy or report the blocker." : "Result unchanged. Use the previous result and proceed."}`,
			};
		}
		return undefined;
	}
}
