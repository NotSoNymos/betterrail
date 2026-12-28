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

export class LoopGuard {
	private last: string | undefined;
	private count = 0;

	reset() {
		this.last = undefined;
		this.count = 0;
	}

	observe(tool: string, input: unknown, content: unknown, details: unknown, failed: boolean) {
		if (tool !== "todo_list") return this.reset();
		const key = digest([input, content, details, failed]);
		if (!key) return this.reset();
		this.count = key === this.last ? this.count + 1 : 1;
		this.last = key;
		const count = this.count;
		if (count < 3) return;
		const pause = count >= 7;
		if (pause) this.reset();
		return {
			pause,
			compact: count >= 4 && !failed,
			text: `[BetterRail] ${count} identical todo_list results in a row. ${pause ? "Paused. After resume change strategy or report the blocker." : count >= 5 ? "Stop repeating todo_list. Change strategy or report the blocker." : "Use the previous result and proceed."}`,
		};
	}
}
