import { randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	watch,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Revision } from "@thinkrail/server/live";

function address() {
	if (process.platform !== "linux") throw new Error("Live server requires Linux");
	const dir = join(homedir(), ".betterrail-live");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const stat = lstatSync(dir);
	if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
		throw new Error("Live directory must be private (0700) and owned by you");
	return dir;
}
function publish(path: string, value: unknown) {
	const temp = `${path}.tmp`;
	writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
	renameSync(temp, path);
}
function remove(path: string) {
	try {
		unlinkSync(path);
	} catch {
		/* already consumed */
	}
}
type Control = (command: string, next?: Revision) => unknown;
const validId = /^[a-f0-9-]{36}$/;
// A crash or SIGKILL can leave the previous private mailbox behind.
// Only one contender may retire this generation. Never reuse its inbox.
function retireExitedOwner(owner: string, dir: string) {
	try {
		const { name, pid } = JSON.parse(readFileSync(owner, "utf8"));
		if (typeof name !== "string" || !validId.test(name) || !Number.isSafeInteger(pid) || pid <= 0)
			return;
		try {
			process.kill(pid, 0);
			return;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ESRCH") return;
		}
		const old = join(dir, name);
		const claim = join(old, "retiring");
		mkdirSync(claim, { mode: 0o700 });
		if (JSON.parse(readFileSync(owner, "utf8")).name === name) unlinkSync(owner);
		rmdirSync(claim);
		rmdirSync(old);
	} catch {
		/* Missing, busy or malformed owner: rely on exclusive creation below. */
	}
}
export function listenLive() {
	const dir = address();
	const owner = join(dir, "owner");
	retireExitedOwner(owner, dir);
	const name = randomUUID();
	const inbox = join(dir, name);
	mkdirSync(inbox, { mode: 0o700 });
	try {
		writeFileSync(owner, JSON.stringify({ name, pid: process.pid }), { flag: "wx", mode: 0o600 });
	} catch (error) {
		rmdirSync(inbox);
		throw error;
	}
	process.once("exit", () => {
		try {
			if (JSON.parse(readFileSync(owner, "utf8")).name === name) unlinkSync(owner);
			rmdirSync(inbox);
		} catch {
			/* stale control files are never replayed */
		}
	});
	return (control: Control) => {
		function scan() {
			for (const id of readdirSync(inbox)) {
				if (!validId.test(id)) continue;
				const file = join(inbox, id);
				const taken = `${file}.taken`;
				try {
					renameSync(file, taken);
				} catch {
					continue;
				}
				try {
					const stat = lstatSync(taken);
					if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.size > 2 * 1024 * 1024)
						throw new Error("Invalid live message");
					const { command, revision, expires } = JSON.parse(readFileSync(taken, "utf8"));
					if (!Number.isFinite(expires) || Date.now() > expires)
						throw new Error("Expired live request");
					const result = control(command, revision);
					publish(`${file}.reply`, { result });
				} catch (error) {
					try {
						publish(`${file}.reply`, { error: String(error) });
					} catch {
						console.error("Cannot acknowledge live request", error);
					}
				} finally {
					remove(taken);
				}
			}
		}
		const drain = () => {
			try {
				scan();
			} catch (err) {
				console.error("Live control failed", err);
			}
		};
		const watcher = watch(inbox, { persistent: false }, drain);
		watcher.on("error", (err) => console.error("Live control watch failed", err));
		scan();
	};
}
export async function sendLive(command: string, revision: Revision) {
	const dir = address();
	const { name } = JSON.parse(readFileSync(join(dir, "owner"), "utf8"));
	if (typeof name !== "string" || !validId.test(name)) throw new Error("Invalid live owner");
	const path = join(dir, name, randomUUID());
	const reply = `${path}.reply`;
	const expires = Date.now() + 15000;
	publish(path, {
		command,
		revision: command === "--takeover" || command === "--live-ui" ? revision : undefined,
		expires,
	});
	try {
		while (Date.now() < expires) {
			if (existsSync(reply)) {
				const answer = JSON.parse(readFileSync(reply, "utf8"));
				if (answer.error) throw new Error(answer.error);
				return answer.result;
			}
			await Bun.sleep(30);
		}
		throw new Error("No acknowledgment. Check --live-status before retrying.");
	} finally {
		remove(path);
		remove(reply);
	}
}
