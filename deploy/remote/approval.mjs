import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { replace } from "./security.mjs";

// RuntimeDirectory is private to the service. Never store a prompt in StateDirectory.
function pathFor(dir, device) {
	if (!/^[a-f0-9]{12}$/.test(device)) throw new Error("Invalid ID");
	const info = statSync(dir);
	if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0)
		throw new Error("Insecure runtime directory");
	return join(dir, `${device}.request`);
}
export async function approve(dir, signal, device, project, params) {
	const path = pathFor(dir, device);
	const challenge = randomUUID();
	const deadline = performance.now() + 30000;
	const reply = `${path}.${challenge}`;
	replace(path, { device, project, ...params, challenge, expires: Date.now() + 30000 });
	try {
		while (!signal.aborted && performance.now() < deadline) {
			try {
				return readFileSync(reply, "utf8") === "YES";
			} catch (e) {
				if (e.code !== "ENOENT") throw e;
			}
			await delay(120, undefined, { signal });
		}
	} catch {
		return false;
	} finally {
		rmSync(reply, { force: true });
		try {
			if (JSON.parse(readFileSync(path)).challenge === challenge) rmSync(path);
		} catch {}
	}
	return false;
}
export async function review(dir, device, question) {
	const path = pathFor(dir, device);
	const raw = readFileSync(path, "utf8");
	const { challenge, expires, ...details } = JSON.parse(raw);
	if (Date.now() >= expires) throw new Error("Expired");
	console.log(
		JSON.stringify(details, null, 2).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "?"),
	);
	const answer = await question("Approve this prompt only? Type YES: ");
	if (Date.now() >= expires || raw !== readFileSync(path, "utf8")) throw new Error("Expired");
	writeFileSync(`${path}.${challenge}`, answer === "YES" ? "YES" : "NO", {
		flag: "wx",
		mode: 0o600,
	});
}
