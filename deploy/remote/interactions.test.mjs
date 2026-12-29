import assert from "node:assert/strict";
import test from "node:test";
import { answer, question, suggestions } from "./interactions.mjs";

const state = { needsInput: { kind: "tool-response", toolCallId: "q" } };
const option = { label: "A", preview: "example", privateKey: "drop" };
const q = { question: "Choose", options: [option, { label: "B" }] };
const call = {
	type: "toolCall",
	id: "q",
	name: "ask_user_question",
	arguments: { questions: [q] },
};
const msg = { role: "assistant", content: [call] };
const form = question(state, [msg]);
const raw = {
	toolCallId: "q",
	cancelled: false,
	answers: [{ selected: [0], custom: "", reason: "", notes: "OK", previewFile: "injected" }],
};
test("only current questions, including a persisted waiting acknowledgment", () => {
	assert.equal(question({}, [msg]), undefined);
	assert.equal(question(state, [{ ...msg, content: [{ ...call, name: "other" }] }]), undefined);
	assert.equal(question(state, [msg, { role: "user" }]), undefined);
	assert.equal(question(state, [msg, { role: "toolResult", toolCallId: "q" }]), undefined);
	assert.deepEqual(
		question(state, [msg, { role: "toolResult", toolCallId: "q", details: { kind: "ack" } }]),
		form,
	);
	assert.equal(form.questions[0].options[0].privateKey, undefined);
});
test("answer is rebuilt from the host, rejecting stale, ambiguous or incomplete input", () => {
	assert.deepEqual(answer(form, raw).answers, [
		{
			questionIndex: 0,
			question: "Choose",
			kind: "option",
			answer: "A",
			preview: "example",
			notes: "OK",
		},
	]);
	assert.equal(answer(form, { ...raw, toolCallId: "stale" }), undefined);
	assert.equal(answer(form, { ...raw, answers: [] }), undefined);
	for (const selected of [[], [0, 1], [0, 0], [-1], [2], ["0"]])
		assert.equal(answer(form, { ...raw, answers: [{ ...raw.answers[0], selected }] }), undefined);
	assert.deepEqual(answer(form, { toolCallId: "q", answers: [], cancelled: true }), {
		answers: [],
		cancelled: true,
	});
});
test("multiple questions support custom options, notes and discussion", () => {
	const a = raw.answers[0];
	const result = answer(
		{ ...form, questions: [{ ...q, multiSelect: true }, q, q] },
		{
			...raw,
			answers: [
				{ ...a, selected: [1, 0], custom: "C" },
				{ ...a, selected: [], custom: "D" },
				{ ...a, selected: [], reason: "context" },
			],
		},
	);
	assert.deepEqual(
		result.answers.map((v) => v.kind),
		["multi", "custom", "discuss"],
	);
	assert.deepEqual(result.answers[0].selected, ["B", "A"]);
	assert.equal(result.answers[2].reason, "context");
});
test("only the latest successful suggestion at rest", () => {
	const name = "suggest_next_steps";
	const m = { ...msg, content: [{ ...call, name }] };
	const r = {
		role: "toolResult",
		toolCallId: "q",
		toolName: name,
		details: { suggestions: ["A", "A", " /no", "B"] },
	};
	const transcript = [m, r, { role: "assistant", stopReason: "stop", content: [] }];
	assert.deepEqual(suggestions({}, transcript), ["A", "B"]);
	for (const busy of [state, { execution: "running" }, { queuedCount: 1 }])
		assert.deepEqual(suggestions(busy, transcript), []);
	assert.deepEqual(suggestions({}, [...transcript, { role: "user" }]), []);
	assert.deepEqual(suggestions({}, [m, { ...r, isError: true }]), []);
	assert.deepEqual(suggestions({}, [m, { ...r, details: { ...r.details, refused: true } }]), []);
});
