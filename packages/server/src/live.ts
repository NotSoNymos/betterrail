import { createHash } from "node:crypto";
import { Script } from "node:vm";

type Api = {
	handlers: typeof import("./host/handlers");
	state: typeof import("./agent/sessionState");
	history: typeof import("./history/extract");
	ignored: typeof import("./git/ignored");
};
const required = {
	handlers: [
		"handleRequest",
		"requestMethodDiagnostic",
		"requestErrorReport",
		"workspaceCreationHandoff",
		"releaseDisabledExtensionQueries",
	],
	state: ["deriveSessionState", "liveStateEntries", "diskStateEntries", "sessionStateMessages"],
	history: ["extractSessionFile", "extractSession", "locateEntry"],
	ignored: ["ignoredPaths"],
} as const;
type Name = keyof Api;
export type Bindings = Record<Name, Record<string, unknown>>;
export type Revision = { engine: string; code: Record<Name, string> };
export const live: { current?: Api } = {};
function revisionId(revision: Revision) {
	return createHash("sha256").update(JSON.stringify(revision)).digest("hex").slice(0, 16);
}

// Like loading a local executable, this accepts trusted code only. Never attach to the web API.
function prepare(revision: Revision, bindings: Bindings): Api {
	const modules = {} as Record<Name, Record<string, unknown>>;
	for (const name of Object.keys(required) as Name[]) {
		const source = revision.code[name];
		if (typeof source !== "string") throw new Error(`Missing module ${name}`);
		const module = { exports: {} as Record<string, unknown> };
		const load = (specifier: string) => {
			if (!Object.hasOwn(bindings[name], specifier))
				throw new Error(`Unbound dependency ${specifier}`);
			return bindings[name][specifier];
		};
		const init = new Script(`(function(module,exports,require){"use strict";\n${source}\n})`, {
			filename: `betterrail-live-${name}.js`,
		}).runInThisContext();
		init(module, module.exports, load);
		for (const key of required[name])
			if (typeof module.exports[key] !== "function") throw new Error(`Missing ${name}.${key}`);
		modules[name] = module.exports;
	}
	const api = modules as unknown as Api;
	if (
		api.handlers.requestMethodDiagnostic("workspace.list") !== "workspace.list" ||
		api.state.diskStateEntries([]).length !== 0 ||
		api.history.extractSession("") !== null
	)
		throw new Error("Live self-test failed");
	return api;
}
export function controller(initial: Revision, bindings: Bindings) {
	let active: { id: string; api?: Api } = { id: revisionId(initial) };
	let saved: typeof active | undefined;
	return (command: string, next?: Revision) => {
		if (command === "--takeover") {
			if (!next || next.engine !== initial.engine)
				throw new Error("Engine mismatch. Restart required.");
			const id = revisionId(next);
			if (active.id !== id) {
				const api = prepare(next, bindings);
				saved = active;
				active = { id, api };
				live.current = api;
			}
		} else if (command === "--rollback") {
			if (!saved) throw new Error("No previous revision");
			[active, saved] = [saved, active];
			if (active.api) live.current = active.api;
			else delete live.current;
		} else if (command !== "--live-status") throw new Error("Unknown live command");
		return {
			pid: process.pid,
			engine: initial.engine,
			active: active.id,
			previous: saved?.id ?? null,
			modules: Object.keys(required),
		};
	};
}
