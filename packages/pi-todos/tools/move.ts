import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { TodoPlan } from "../core/index.ts";
import { errorResult, storeFor, textResult } from "./shared.ts";

const parameters = Type.Object({
	ids: Type.Array(Type.String(), { minItems: 1 }),
	group: Type.String({ minLength: 1 }),
});

export function registerTodoMove(pi: ExtensionAPI): void {
	pi.registerTool<typeof parameters, { plan: TodoPlan } | { error: string }>({
		name: "todo_move",
		label: "Move TODO steps",
		description:
			"Move existing grouped steps by id into an existing or new group by title in one operation. Preserves IDs, status, evidence and source order. Use todo_promote for loose items.",
		promptSnippet: "todo_move — regroup existing steps atomically by ids and destination group.",
		parameters,
		async execute(_id, params, _signal, _update, ctx) {
			try {
				const plan = storeFor(ctx).move(params.ids, params.group);
				return textResult(`Grouped ${params.ids.length} steps in ${params.group}.`, { plan });
			} catch (error) {
				return errorResult(error instanceof Error ? error.message : String(error));
			}
		},
	});
}
