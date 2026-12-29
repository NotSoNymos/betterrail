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
export type Revision = { engine: string; web?: string; code: Record<Name, string> };
export const live: { current?: Api; ui?: { id: string; dir: string; fallback?: string } } = {};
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
export function controller(
	initial: Revision,
	bindings: Bindings,
	resolveWeb?: (id: string) => string,
) {
	function snapshot(revision: Revision, api?: Api) {
		const web = revision.web;
		if (resolveWeb && !web) throw new Error("Missing UI");
		const dir = web && resolveWeb?.(web);
		return { revision, id: revisionId(revision), api, dir };
	}
	let active = snapshot(initial);
	let saved: typeof active | undefined;
	function publish() {
		if (active.api) live.current = active.api;
		else delete live.current;
		const {
			dir,
			revision: { web },
		} = active;
		if (dir && web && live.ui?.id !== web)
			live.ui = { id: web, dir, ...(live.ui ? { fallback: live.ui.dir } : {}) };
	}
	publish();
	return (command: string, next?: Revision) => {
		if (command === "--takeover" || command === "--live-ui") {
			if (!next || next.engine !== initial.engine)
				throw new Error("Engine mismatch. Restart required.");
			const uiOnly = command === "--live-ui";
			if (uiOnly && (!resolveWeb || !next.web)) throw new Error("UI unavailable");
			const candidate = uiOnly && next.web ? { ...active.revision, web: next.web } : next;
			if (active.id !== revisionId(candidate)) {
				const installed = snapshot(candidate, uiOnly ? active.api : prepare(candidate, bindings));
				saved = active;
				active = installed;
				publish();
			}
		} else if (command === "--rollback") {
			if (!saved) throw new Error("No previous revision");
			if (saved.revision.web) resolveWeb?.(saved.revision.web);
			[active, saved] = [saved, active];
			publish();
		} else if (command !== "--live-status") throw new Error("Unknown live command");
		return {
			pid: process.pid,
			engine: initial.engine,
			active: active.id,
			previous: saved?.id ?? null,
			web: active.revision.web ?? null,
			previousWeb: saved?.revision.web ?? null,
			modules: Object.keys(required),
		};
	};
}
