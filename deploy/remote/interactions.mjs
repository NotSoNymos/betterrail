// Rebuild the extension response from the host's own options. Never forward a
// device-provided tool name, response object, path or option label.
const fields = (item, keys) =>
	Object.fromEntries(keys.filter((k) => typeof item[k] === "string").map((k) => [k, item[k]]));
const preview = ["preview", "previewFile", "previewBefore"];
const calls = (m) =>
	Array.isArray(m?.content) ? m.content.filter((b) => b?.type === "toolCall") : [];
const text = (v, max) => typeof v === "string" && v.length <= max;
export function question(state, messages) {
	const waiting = state?.needsInput;
	const id = waiting?.toolCallId;
	if (waiting?.kind !== "tool-response" || !id || !text(id, 512)) return;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role === "user") return;
		if (m.role === "toolResult" && m.toolCallId === id && m.details?.kind !== "ack") return;
		if (m.role !== "assistant") continue;
		const call = calls(m).find((b) => b.id === id);
		if (!call) continue;
		if (call.name !== "ask_user_question" || ["error", "aborted"].includes(m.stopReason)) return;
		const qs = call.arguments?.questions;
		if (!Array.isArray(qs) || !qs.length || qs.length > 16) return;
		const questions = [];
		for (const q of qs) {
			if (
				!q?.question ||
				!text(q.question, 16000) ||
				!Array.isArray(q.options) ||
				!q.options.length ||
				q.options.length > 64
			)
				return;
			if (
				q.options.some((o) => !o?.label || !text(o.label, 4000)) ||
				new Set(q.options.map((o) => o.label)).size !== q.options.length
			)
				return;
			questions.push({
				...fields(q, ["question", "header", ...preview]),
				multiSelect: q.multiSelect === true,
				options: q.options.map((o) =>
					fields(o, ["label", "description", "recommendedReason", ...preview]),
				),
			});
		}
		if (Buffer.byteLength(JSON.stringify(questions)) > 192 * 1024) return;
		return { toolCallId: id, questions };
	}
}
export function suggestions(state, messages) {
	if (
		!state ||
		state.needsInput ||
		state.execution === "running" ||
		state.queuedCount ||
		state.modelPaused ||
		state.loopPaused
	)
		return [];
	const results = new Map();
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role === "toolResult") {
			results.set(m.toolCallId, m);
			continue;
		}
		if (m.role === "system") continue;
		if (m.role !== "assistant" || ["error", "aborted"].includes(m.stopReason)) break;
		const tools = calls(m);
		if (!tools.length && m.stopReason === "stop") continue;
		const last = tools.at(-1);
		if (last?.name !== "suggest_next_steps" || tools.some((t) => t.name === "ask_user_question"))
			break;
		const r = results.get(last.id);
		if (!r || r.isError || r.details?.refused || r.toolName !== "suggest_next_steps") break;
		const items = r.details?.suggestions ?? last.arguments?.suggestions;
		if (!Array.isArray(items)) break;
		return [
			...new Set(items.filter((v) => text(v, 32000) && v.trim() && !v.trimStart().startsWith("/"))),
		].slice(0, 8);
	}
	return [];
}
export function answer(form, raw) {
	if (!form || raw?.toolCallId !== form.toolCallId || !Array.isArray(raw.answers)) return;
	if (raw.cancelled === true && !raw.answers.length) return { answers: [], cancelled: true };
	if (raw.cancelled !== false || raw.answers.length !== form.questions.length) return;
	const answers = [];
	for (const [questionIndex, q] of form.questions.entries()) {
		const a = raw.answers[questionIndex];
		if (!a || !text(a.custom, 4000) || !text(a.notes, 4000) || !text(a.reason, 16)) return;
		const indices = a.selected;
		if (
			!Array.isArray(indices) ||
			indices.length > q.options.length ||
			new Set(indices).size !== indices.length ||
			indices.some((i) => !Number.isInteger(i) || i < 0 || i >= q.options.length)
		)
			return;
		const chosen = indices.map((i) => q.options[i]);
		const custom = a.custom.trim(),
			notes = a.notes.trim();
		const base = { questionIndex, question: q.question, ...(notes ? { notes } : {}) };
		if (a.reason) {
			if (custom || chosen.length || !["unclear", "irrelevant", "context"].includes(a.reason))
				return;
			answers.push({ ...base, kind: "discuss", answer: null, reason: a.reason });
		} else if (!chosen.length && !custom) return;
		else if (q.multiSelect)
			answers.push({
				...base,
				kind: "multi",
				selected: chosen.map((o) => o.label),
				answer: custom || null,
			});
		else if (custom && !chosen.length) answers.push({ ...base, kind: "custom", answer: custom });
		else if (!custom && chosen.length === 1)
			answers.push({
				...base,
				kind: "option",
				answer: chosen[0].label,
				...fields(chosen[0], preview),
			});
		else return;
	}
	return { answers, cancelled: false };
}
