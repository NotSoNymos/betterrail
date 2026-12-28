import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerTodoAdd } from "./add.ts";
import { registerTodoList } from "./list.ts";
import { registerTodoMove } from "./move.ts";
import { registerTodoPlanSummary } from "./planSummary.ts";
import { registerTodoPromote } from "./promote.ts";
import { registerTodoRemove } from "./remove.ts";
import { registerTodoUpdate } from "./update.ts";
import { registerTodoWrite } from "./write.ts";

export function registerTodoTools(pi: ExtensionAPI): void {
	registerTodoList(pi);
	registerTodoMove(pi);
	registerTodoAdd(pi);
	registerTodoUpdate(pi);
	registerTodoPromote(pi);
	registerTodoRemove(pi);
	registerTodoWrite(pi);
	registerTodoPlanSummary(pi);
}
