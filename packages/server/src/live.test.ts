import { afterEach, expect, test } from "bun:test";
import { controller, live, type Revision } from "./live";

const revision: Revision = {
	engine: "test",
	code: {
		handlers: `module.exports={
   handleRequest:async (_,p)=>{await p;return "first"},
   workspaceCreationHandoff(){}, releaseDisabledExtensionQueries(){},
   requestErrorReport(){},requestMethodDiagnostic(name){return name}
 }`,
		state:
			"module.exports={deriveSessionState(){}, liveStateEntries(){}, diskStateEntries(){return []}, sessionStateMessages(){}}",
		history:
			"module.exports={extractSessionFile(){},extractSession(){return null},locateEntry(){}}",
		ignored: "module.exports={ignoredPaths(){}}",
	},
};
const initial = { ...revision, engine: "test", code: { ...revision.code, handlers: "stock" } };
const start = () => controller(initial, { handlers: {}, state: {}, history: {}, ignored: {} });
afterEach(() => {
	delete live.current;
});

test("bad builds leave the installed revision and rollback state intact", () => {
	const control = start();
	expect(() => control("--rollback")).toThrow();
	const installed = control("--takeover", revision);
	const api = live.current;
	expect(() => control("--takeover", { ...revision, engine: "different" })).toThrow("mismatch");
	for (const ignored of [
		'throw Error("failed init")',
		"{",
		"module.exports={}",
		'require("other")',
	]) {
		expect(() =>
			control("--takeover", { ...revision, code: { ...revision.code, ignored } }),
		).toThrow();
		expect(live.current).toBe(api);
		expect(control("--live-status")).toEqual(installed);
	}
	expect(control("--takeover", revision)).toEqual(installed);
	expect(control("--rollback").active).toBe(installed.previous as string);
	expect(live.current).toBeUndefined();
});
test("handlers already running finish in their original revision", async () => {
	const control = start();
	control("--takeover", revision);
	let finish = () => {};
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const invoke = () => live.current?.handlers.handleRequest("test", gate, { clientKey: "test" });
	const pending = invoke();
	control("--takeover", {
		...revision,
		code: { ...revision.code, handlers: revision.code.handlers.replace("first", "second") },
	});
	const next = invoke();
	finish();
	expect(await pending).toBe("first");
	expect(await next).toBe("second");
	control("--rollback");
	expect(await invoke()).toBe("first");
});
