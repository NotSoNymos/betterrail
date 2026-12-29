import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { WebSocket } from "ws";
import { tabChange } from "./mobile.mjs";
import { adminServer } from "./panel.mjs";

test("desktop socket requires exact local UI origin", async (t) => {
	const server = adminServer({ port: 24242, digest: "a".repeat(64) });
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const url = `ws://127.0.0.1:${server.address().port}/tabs`;
	const foreign = new WebSocket(url, { origin: "http://localhost:24111" });
	await once(foreign, "error");
	const local = new WebSocket(url, { origin: "http://localhost:24242" });
	await once(local, "open");
	local.close();
	await once(local, "close");
});

test("only authorized developer may edit visible groups; rebuild messages", () => {
	const auth = { request: (_, p) => p.workspaceId === "w" && p.sessionId === "s" };
	const first = { workspaceId: "w", sessionId: "s", group: { id: "group" } };
	const other = { workspaceId: "x", sessionId: "x", group: first.group };
	const edit = { workspaceId: "w", sessionId: "s", op: "fold", folded: true };
	const changes = (p, role = "developer", rows = [first]) =>
		tabChange(p, auth, role, rows, new Map());
	assert.deepEqual(changes({ ...edit, extra: 1 }), edit);
	assert.equal(changes(edit, "viewer"), undefined);
	assert.equal(changes(edit, "operator"), undefined);
	assert.equal(changes(edit, "developer", [first, other]), undefined);
	assert.equal(changes({ ...edit, sessionId: "x" }), undefined);
	assert.equal(changes({ ...edit, op: "before", target: "x" }), undefined);
	assert.equal(changes({ ...edit, op: "create", color: 6, title: "Review" }), undefined);
	assert.equal(changes({ ...edit, op: "delete" }), undefined);
});
