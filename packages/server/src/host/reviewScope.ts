import type { ReviewFrequency, TodoItem, TodoPlan } from "@thinkrail/contracts";

export function reviewScope(plan: TodoPlan, id: string, frequency: ReviewFrequency) {
	const group = plan.groups.find((g) => g.todos.some((item) => item.id === id));
	const all = [...plan.todos, ...plan.groups.flatMap((g) => g.todos)];
	const item = all.find((step) => step.id === id);
	if (!item) throw new Error(`No TODO with id "${id}".`);
	if (frequency === "manual") return { wait: "Reviews are manual. Continue the plan." } as const;
	const items = frequency === "plan" ? all : frequency === "group" && group ? group.todos : [item];
	if (items.some((step) => step.status !== "done")) {
		return {
			wait: `Review deferred until the ${frequency} is complete. Continue working, then call request_review once after the last step, even if it changes no files.`,
		} as const;
	}
	const members = items.filter((step) => step.review);
	const needsReview = (step: TodoItem) =>
		step.review?.state !== "reviewed" || Boolean(step.review.unreviewedShas?.length);
	if (!members.some(needsReview)) {
		return { wait: "No outstanding changes to review. Continue the plan." } as const;
	}
	const title = frequency === "plan" ? "Plan" : (group?.title ?? item.title);
	return { title, members } as const;
}

export function reviewBudget(previous: number | undefined, enabled: boolean, limit: number) {
	const spent = Math.max(0, previous ?? 0);
	return { spent, canAutoFix: enabled && spent < limit };
}
