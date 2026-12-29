import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { invite, parse } from "./remote.mjs";
import { endpoint, identity, random } from "./tunnel.mjs";

test("device identity persists outside the checkout", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "betterrail-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	assert.equal(identity(dir).pin, identity(dir).pin);
});
test("invitation roundtrip excludes the host credential and expires", () => {
	const host = { url: "wss://relay.example.org", id: { pin: random() }, token: random() };
	const qr = invite(host);
	assert.deepEqual(parse(qr.text), {
		url: host.url,
		pin: host.id.pin,
		secret: qr.secret,
		expires: qr.expires,
	});
	assert.equal(Buffer.from(qr.text.slice(4), "base64url").toString().includes(host.token), false);
	assert.throws(() => parse(invite(host, -1).text));
});
test("relay endpoint requires secure WebSockets without userinfo", () => {
	assert.throws(() => endpoint("ws://relay.example.org"));
	assert.throws(() => endpoint("wss://secret@relay.example.org"));
});

import { readFileSync, writeFileSync } from "node:fs";
import { access, grant } from "./access.mjs";
import { approve, review } from "./approval.mjs";
import { logger } from "./security.mjs";

test("scope is derived from engine membership; roles are enforced and params rebuilt", () => {
	assert.throws(() => access({ role: "root", scope: "*" }));
	const p = { sessionId: "s", workspaceId: "w", text: "hello", extra: true };
	for (const role of ["viewer", "operator", "developer"]) {
		const a = access({ role, scope: "p" });
		a.filter("project.list", {}, [{ id: "p" }, { id: "private" }]);
		assert.equal(a.request("workspace.list", { projectId: "private" }), undefined);
		a.filter("workspace.list", { projectId: "p" }, [{ id: "w", projectId: "p" }]);
		a.filter("session.list", p, [p]);
		assert.equal(a.request("chat.create", {}), undefined);
		assert.equal(a.request("session.nudge", { ...p, text: " /test" }), undefined);
		assert.equal(!!a.request("session.nudge", p), role === "developer");
		assert.equal(!!a.request("session.abort", p), role !== "viewer");
		assert.deepEqual(a.request("session.getMessages", p), { sessionId: "s", workspaceId: "w" });
		assert.equal(a.push("pi.event", { ...p, workspaceId: "other" }), undefined);
		a.push("session.deleted", p);
		assert.equal(a.request("session.getMessages", p), undefined);
	}
});
test("local approval succeeds only once, cancellation fails closed", {
	timeout: 3000,
}, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "br-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const device = "abcdef123456";
	for (const answer of ["YES", "NO"]) {
		const decision = approve(dir, new AbortController().signal, device, "p", { text: "test" });
		await review(dir, device, async () => answer);
		assert.equal(await decision, answer === "YES");
	}
	const ac = new AbortController();
	const cancelled = approve(dir, ac.signal, device, "p", {});
	ac.abort();
	assert.equal(await cancelled, false);
});
test("log rotation and rate cap", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "br-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "security.log");
	writeFileSync(path, Buffer.alloc(1048576));
	const log = logger(dir);
	for (let i = 0; i < 32; i++) log("deny");
	assert.equal(readFileSync(`${path}.1`).length, 1048576);
	assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 16);
});

test("old grants never acquire direct prompt authority implicitly", () => {
	assert.equal(access({ role: "developer", scope: "p" }).directPrompts, false);
	assert.equal(access(grant("developer", "p")).directPrompts, true);
	for (const role of ["operator", "viewer"]) {
		assert.equal(access({ ...grant(role, "p"), directPrompts: true }).directPrompts, false);
	}
});

test("Intercom includes only conversation fields and reply metadata", () => {
	const a=access({role: "viewer", scope: "p"});
	const p={workspaceId: "w", sessionId: "s"};
	a.filter("project.list", {}, [{id: "p"}]);
	a.filter("workspace.list", {projectId: "p"}, [{id: "w", projectId: "p"}]);
	a.filter("session.list", p, [p]);
	const line={incoming: true, peer: "Review", text: "OK", at: 1720000000000, id: "b", replyTo: "a"};
	assert.ok(a.request("session.intercom", p));
	assert.deepEqual(a.filter("session.intercom", p, [{...line, private: "hide"}]), [line]);
	assert.equal(a.request("session.intercom", {...p, workspaceId: "other"}), undefined);
});
