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
