import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { adminServer, controller } from "./panel.mjs";
import { invite } from "./remote.mjs";
import { hash, random } from "./tunnel.mjs";

test("panel requires exact origin and a separate revocable session", async (t) => {
	const password = random();
	const server = adminServer({
		digest: hash(password),
		port: 24242,
		audit: () => {},
		action: () => ({ ok: true }),
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const url = `http://127.0.0.1:${server.address().port}`;
	const post = (data, key = "", origin = url) =>
		fetch(`${url}/api`, {
			method: "POST",
			headers: { origin, authorization: `Bearer ${key}`, "content-type": "application/json" },
			body: JSON.stringify(data),
		});
	const res = await fetch(url);
	assert.match(
		res.headers.get("content-security-policy"),
		/frame-ancestors http:\/\/127.0.0.1:24242 /,
	);
	assert.equal(res.headers.get("cache-control"), "no-store");
	const login = { op: "login", password };
	assert.equal((await post(login, "", "http://127.0.0.1:24242")).status, 403);
	assert.equal((await post({ op: "state" })).status, 401);
	assert.equal((await post({ op: "login", password: "bad" })).status, 401);
	const { key } = await (await post(login)).json();
	assert.equal((await post({ op: "state" }, key)).status, 200);
	await post({ op: "logout" }, key);
	assert.equal((await post({ op: "state" }, key)).status, 401);
});
test("controller protects credentials, matches code, changes roles and persists emergency stop", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "br-panel-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const pin = random(),
		id = pin.slice(0, 12),
		token = random();
	const read = (path) => JSON.parse(readFileSync(path));
	const path = join(root, pin);
	let closed = 0,
		active,
		aborted = false;
	const options = {
		root,
		port: 24242,
		hostConfig: () => ({ id: { pin: random() }, ...read(join(root, "host.json")) }),
		deviceIds: () => (existsSync(path) ? [pin] : []),
		devicePath: () => path,
		lookup: (value) => {
			assert.equal(value, id);
			return path;
		},
		read,
		save: (p, r) => writeFileSync(p, JSON.stringify(r)),
		audit: () => {},
		invite,
		watchDevices: (_cfg, _port, _load, { live }) => {
			active = live;
			return () => {
				closed++;
				live.clear();
			};
		},
		enroll: async (_cfg, _inv, confirm, store, signal) => {
			signal.addEventListener("abort", () => {
				aborted = true;
			});
			if (!(await confirm(id, signal, true))) throw new Error("declined");
			store({ pin, route: random(), mobile: true });
		},
	};
	const { action } = controller(options);
	assert.equal((await action({ op: "state" })).enabled, false);
	await assert.rejects(action({ op: "configure", url: "ws://example.org", token }));
	const state = await action({ op: "configure", url: "wss://example.org", token });
	assert.equal(state.enabled, true);
	assert.equal(JSON.stringify(state).includes(token), false);
	const input = { op: "invite", scope: "p", role: "viewer" };
	await action(input);
	await action({ op: "confirm", code: pin.slice(12, 24) });
	await delay(1);
	assert.equal(existsSync(path), false);
	await action({ op: "cancel" });
	await action(input);
	await action({ op: "confirm", code: id });
	await delay(1);
	assert.equal(read(path).directPrompts, false);
	active.set(pin, { destroy: () => active.delete(pin) });
	assert.equal((await action({ op: "state" })).devices[0].connected, true);
	await action({ op: "grant", id, role: "developer", scope: "p" });
	assert.equal(read(path).directPrompts, true);
	assert.equal(active.size, 0);
	await action({ op: "cancel" });
	await action(input);
	aborted = false;
	await action({ op: "disable" });
	assert.equal(aborted, true);
	assert.equal(closed, 1);
	const next = controller(options);
	assert.equal((await next.action({ op: "state" })).enabled, false);
	await assert.rejects(next.action(input));
	await next.action({ op: "enable" });
	await next.action({ op: "revoke", id });
	assert.equal(existsSync(path), false);
	next.halt();
});
