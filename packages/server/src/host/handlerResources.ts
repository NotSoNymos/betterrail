import { listSessionStates } from "../agent";
import { createExtensionQueries } from "../extensions";
import { getConfig } from "../settings";
import { listAllWorkspaceRecords } from "../workspaces";
import { extensionHostServices } from "./extensionHost";
import { trailingSingleFlight } from "./sessionStateList";

// These resources outlive any one revision of the request handlers.
export const creationClients = new Map<string, string>();
export const extensionQueries = createExtensionQueries({
	isDisabled: (name) => getConfig().disabledExtensions.includes(name),
	services: extensionHostServices,
});
export const sharedSessionStateList = trailingSingleFlight(() =>
	listSessionStates(
		listAllWorkspaceRecords().map(({ id, projectId, worktreePath }) => ({
			id,
			projectId,
			cwd: worktreePath,
		})),
	),
);
