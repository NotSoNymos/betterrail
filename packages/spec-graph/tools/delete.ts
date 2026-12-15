import { rmSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { errorResult, stillCurrent, textResult, withMutation } from "./shared.ts";

const parameters = Type.Object({
	id: Type.String({ description: "Id of the spec to delete." }),
});

export function registerSpecDelete(pi: ExtensionAPI): void {
	pi.registerTool<typeof parameters, { id: string; path: string } | { error: string }>({
		name: "spec_delete",
		label: "Spec Delete",
		description:
			"Delete a spec file by id. Other specs may still reference it afterward — run spec_validate to find dangling links.",
		promptSnippet: "spec_delete — delete a spec file by id.",
		parameters,
		async execute(_callId, params, _signal, _onUpdate, ctx) {
			return withMutation(ctx.cwd, (index) => {
				const record = index.recordForId(params.id);
				const path = record?.rel;
				if (!path) return errorResult(`No spec with id "${params.id}".`);
				try {
					if (!stillCurrent(ctx.cwd, record))
						return errorResult("Spec changed during scan. Retry the deletion.");
					rmSync(record.abs);
				} catch (err) {
					return errorResult(`Failed to delete ${path}: ${(err as Error).message}`);
				}
				return textResult(`Deleted ${path} (id: ${params.id}).`, { id: params.id, path });
			});
		},
	});
}
