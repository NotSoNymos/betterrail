import { once } from "node:events";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

interface Pausable {
	modelHold?: EventTarget;
	sessionManager: { getSessionFile(): string | undefined };
}

function marker(session: Pausable) {
	const file = session.sessionManager.getSessionFile();
	return file ? `${file}.paused` : undefined;
}

export function restorePause(session: Pausable) {
	const path = marker(session);
	if (path && existsSync(path)) session.modelHold ??= new EventTarget();
}

export function setPaused(session: Pausable, paused: boolean) {
	if (Boolean(session.modelHold) === paused) return;
	const path = marker(session);
	if (paused) {
		if (path) {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			writeFileSync(path, "", { flag: "wx", mode: 0o600 });
		}
		session.modelHold = new EventTarget();
	} else {
		if (path) rmSync(path, { force: true });
		const hold = session.modelHold;
		delete session.modelHold;
		hold?.dispatchEvent(new Event("resume"));
	}
}

export async function waitForResume(session: Pausable, signal?: AbortSignal) {
	while (session.modelHold) {
		await once(session.modelHold, "resume", { signal });
	}
	signal?.throwIfAborted();
}
