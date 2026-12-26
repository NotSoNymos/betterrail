import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { PlanReviewResult } from "@thinkrail/contracts";
import { Type } from "typebox";

export const REQUEST_REVIEW_TOOL_NAME = "request_review";

export const RequestReviewSchema = Type.Object({
	itemId: Type.String({
		description: "The plan item id (todo id) whose completed change set should be reviewed.",
	}),
});

const DESCRIPTION =
	"Request an independent read-only review at the configured plan boundary. Pass the last completed step id. Follow the returned action.";

let frequency: () => string = () => "step";

export function setReviewFrequencyResolver(resolve: () => string) {
	frequency = resolve;
}

function guidelines() {
	const mode = frequency();
	const timing =
		mode === "plan"
			? "Call request_review ONCE after all plan steps are done, even if the last step changed no files."
			: mode === "group"
				? "Call request_review ONCE after all steps in a group are done, even if the last step changed no files. Review each ungrouped changed step separately."
				: "After marking a step done, call request_review if it changed files. Skip request_review for a step that changed no files.";
	return [
		timing,
		"Follow the next action in the tool result. A deferred review means continue the plan without waiting or retrying until the boundary.",
	];
}

export interface RequestReviewOutcome {
	result?: PlanReviewResult;
	/** The worker-facing text the tool returns — composed host-side so it can honor reviewAutoFix. */
	text: string;
}

export type RequestReviewHandler = (
	sessionId: string,
	itemId: string,
	signal: AbortSignal | undefined,
) => Promise<RequestReviewOutcome>;

const unavailableHandler: RequestReviewHandler = () => {
	throw new Error("Plan-step review is not available on this host.");
};

let handler = unavailableHandler;

export function setRequestReviewHandler(fn: RequestReviewHandler | null): void {
	handler = fn ?? unavailableHandler;
}

export function createRequestReviewTool(): ToolDefinition<
	typeof RequestReviewSchema,
	PlanReviewResult | undefined
> {
	return {
		name: REQUEST_REVIEW_TOOL_NAME,
		label: "Request Review",
		description: DESCRIPTION,
		promptGuidelines: guidelines(),
		parameters: RequestReviewSchema,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const { itemId } = params;
			const { result, text } = await handler(ctx.sessionManager.getSessionId(), itemId, signal);
			return { content: [{ type: "text", text }], details: result };
		},
	};
}

export function requestReviewExtension(pi: ExtensionAPI): void {
	pi.registerTool(createRequestReviewTool());
}
