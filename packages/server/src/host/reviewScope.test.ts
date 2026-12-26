import { expect, test } from "bun:test";
import type { TodoItem, TodoPlan } from "@thinkrail/contracts";
import { reviewBudget, reviewScope } from "./reviewScope";

function step(id: string): TodoItem {
	return {
		id,
		title: id,
		status: "done",
		origin: "agent",
		createdAt: "",
		updatedAt: "",
		review: { state: "unreviewed", revision: 1 },
	};
}

test("group waits for verification without changes and excludes unrelated work", () => {
	const verify = step("verify");
	delete verify.review;
	verify.status = "in_progress";
	const other = step("other");
	other.status = "pending";
	const plan: TodoPlan = {
		todos: [other],
		groups: [{ id: "g", title: "group", status: "active", todos: [step("a"), step("b"), verify] }],
	};
	expect(reviewScope(plan, "a", "group").wait).toBeDefined();
	verify.status = "done";
	expect(reviewScope(plan, "verify", "group").members?.map((t) => t.id)).toEqual(["a", "b"]);
	expect(reviewScope(plan, "verify", "plan").wait).toBeDefined();
	expect(reviewScope(plan, "verify", "manual").wait).toBeDefined();
	other.status = "done";
	expect(reviewScope(plan, "verify", "plan").members?.length).toBe(3);
	expect(reviewScope(plan, "other", "group").members?.length).toBe(1);
});

test("increasing the cap or enabling fixes reopens available rounds", () => {
	expect(reviewBudget(-1, true, 5)).toEqual({ spent: 0, canAutoFix: true });
	expect(reviewBudget(2, false, 5).canAutoFix).toBe(false);
	expect(reviewBudget(2, true, 2).canAutoFix).toBe(false);
	expect(reviewBudget(2, true, 5).canAutoFix).toBe(true);
});
