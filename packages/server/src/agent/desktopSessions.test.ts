import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSessionDirFor, writeFixtureSession } from "../history/testFixtures";
import {
	desktopSessionStates,
	desktopSessions,
	disposeAllSessions,
	initializeSessionStates,
} from "./agentSessionManager";

test("desktop restores only placed chats, keeps unread states and searches the complete archive", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "br-desktop-"));
	const { PI_CODING_AGENT_DIR, THINKRAIL_DATA_DIR } = process.env;
	process.env.PI_CODING_AGENT_DIR = cwd;
	process.env.THINKRAIL_DATA_DIR = join(cwd, "data");
	try {
		const w = { id: "ws", projectId: "p", cwd };
		const dir = defaultSessionDirFor(cwd, cwd);
		const write = (n: number) =>
			writeFixtureSession(dir, {
				cwd,
				messages: [
					{ role: "user", text: "hello", timestamp: n },
					{ role: "assistant", text: "ok", timestamp: n + 1, stopReason: "stop" },
				],
			});
		const a = write(1000),
			b = write(3000);
		await initializeSessionStates([w]);
		const c = write(2000);
		expect((await desktopSessions(w.id, cwd, [a.id], false)).map((x) => x.sessionId)).toEqual([
			a.id,
		]);
		const verified = await desktopSessionStates([w], "verify");
		expect(verified.find((x) => x.sessionId === c.id)?.state.completionUnread).toBe(true);
		expect(verified.some((x) => x.sessionId === a.id)).toBe(false);
		expect((await desktopSessions(w.id, cwd, [], false))[0]?.sessionId).toBe(b.id);
		expect(await desktopSessions(w.id, cwd, [], true)).toHaveLength(3);
		expect(await desktopSessionStates([w], "search")).toHaveLength(3);
		disposeAllSessions();
		expect((await desktopSessionStates([w], "cached")).map((x) => x.sessionId)).toContain(c.id);
		rmSync(c.path);
		expect((await desktopSessionStates([w], "verify")).map((x) => x.sessionId)).not.toContain(c.id);
	} finally {
		disposeAllSessions();
		if (PI_CODING_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = PI_CODING_AGENT_DIR;
		if (THINKRAIL_DATA_DIR === undefined) delete process.env.THINKRAIL_DATA_DIR;
		else process.env.THINKRAIL_DATA_DIR = THINKRAIL_DATA_DIR;
		rmSync(cwd, { recursive: true, force: true });
	}
});
