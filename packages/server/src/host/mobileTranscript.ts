import type { TranscriptMessage } from "@thinkrail/contracts";

const textLimit = 48000;
function text(value: unknown, limit = textLimit) {
	return typeof value === "string"
		? value.length > limit
			? `${value.slice(0, limit)}…`
			: value
		: "";
}
function object(v: unknown): Record<string, unknown> {
	return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

// Keep only the fields needed for rendering, direct questions and follow-up suggestions.
function compact(m: TranscriptMessage) {
	const { role } = m;
	const v = object(m);
	let left = role === "toolResult" ? 2000 : textLimit;
	const content: Record<string, unknown>[] = [];
	if (Array.isArray(v.content)) {
		for (const raw of v.content) {
			const part = object(raw);
			if (part.type === "toolCall") {
				const { name, id } = part;
				const interactive = name === "ask_user_question" || name === "suggest_next_steps";
				content.push({
					type: "toolCall",
					id: text(id, 512),
					name: text(name, 256),
					arguments: interactive ? part.arguments : undefined,
				});
			} else if (part.type === "image") content.push({ type: "image" });
			else if (part.type === "text" && left > 0) {
				const body = text(part.text, left);
				left -= body.length;
				content.push({ type: "text", text: body });
			}
			if (content.length >= 512) break;
		}
	}
	const details = object(v.details);
	return {
		role,
		content: typeof v.content === "string" ? text(v.content, left) : content,
		customType: text(v.customType, 128),
		toolName: text(v.toolName, 256),
		toolCallId: text(v.toolCallId, 512),
		isError: v.isError === true,
		stopReason: text(v.stopReason, 64),
		errorMessage: text(v.errorMessage, 2048),
		details:
			v.toolName === "suggest_next_steps"
				? { suggestions: details.suggestions, refused: !!details.refused }
				: details.kind === "ack"
					? { kind: "ack" }
					: undefined,
	};
}

export function latestMockup(rows: TranscriptMessage[]) {
	for (let i = rows.length - 1; i >= 0; i--) {
		const m = rows[i];
		if (m?.role !== "toolResult" || m.toolName !== "visualize" || m.isError) continue;
		const info = object(m.details);
		if (info.type !== "file") continue;
		const path = info.path;
		if (typeof path !== "string" || path.length > 1024 || !/[.](?:html?|svg)$/i.test(path))
			continue;
		if (
			path.includes("\\") ||
			path.includes(":") ||
			Array.from(path).some((c) => c.charCodeAt(0) < 32) ||
			path.split("/").some((part) => !part || part === ".." || part === ".git")
		)
			return;
		return {
			path,
			title: text(info.title, 120) || path.split("/").at(-1) || "Макет",
			svg: /\.svg$/i.test(path),
		};
	}
	return;
}

export function mobileSlice(rows: TranscriptMessage[], from: number) {
	if (!Number.isSafeInteger(from) || from < 0 || from > rows.length)
		throw new Error("Invalid mobile cursor");
	let size = 0;
	const mobileRows: ReturnType<typeof compact>[] = [];
	for (let i = from; i < rows.length; i++) {
		const row = rows[i];
		if (!row) throw new Error("Missing message");
		const item = compact(row);
		const bytes = Buffer.byteLength(JSON.stringify(item));
		if (bytes > 2 * 1024 * 1024) throw new Error("Mobile interaction too large");
		if (size + bytes > 4 * 1024 * 1024) return { mobileRows, mobileNext: i };
		mobileRows.push(item);
		size += bytes + 1;
	}
	return { mobileRows };
}
