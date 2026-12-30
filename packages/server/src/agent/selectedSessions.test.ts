import { expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSessionDirFor, writeFixtureSession } from "../history/testFixtures";
import { listSessions } from "./agentSessionManager";

test("selected sessions validate paths, skip unrelated damaged transcripts and expire stale hints", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "br-select-"));
	const prev = process.env.PI_CODING_AGENT_DIR;
	const data = process.env.THINKRAIL_DATA_DIR;
	process.env.PI_CODING_AGENT_DIR = cwd;
	process.env.THINKRAIL_DATA_DIR = join(cwd, "data");
	try {
		const dir = defaultSessionDirFor(cwd, cwd);
		const messages = [{ role: "user" as const, text: "example", timestamp: Date.now() }];
		const old = writeFixtureSession(dir, { cwd, messages });
		const other = writeFixtureSession(dir, { cwd: cwd + "-other", messages });
		const id = Bun.randomUUIDv7();
		const ms = Number.parseInt(id.slice(0, 13).replace("-", ""), 16);
		const fresh = writeFixtureSession(dir, { id, cwd, messages });
		renameSync(
			fresh.path,
			join(dir, new Date(ms).toISOString().replace(/[:.]/g, "-") + "_" + id + ".jsonl"),
		);
		writeFileSync(join(dir, "100_unrelated.jsonl"), "{broken\n");
		const read = (ids: string[]) => listSessions("w", cwd, ids);
		expect(await read([])).toEqual([]);
		expect((await read([id, id])).map((x) => x.sessionId)).toEqual([id]);
		expect((await read([old.id, other.id, "missing"])).map((x) => x.sessionId)).toEqual([old.id]);
		rmSync(old.path);
		expect(await read([old.id])).toEqual([]);
		await expect(read(["../invalid"])).rejects.toThrow("Invalid session selection");
		await expect(read(Array(2002).fill(id))).rejects.toThrow("Invalid session selection");
	} finally {
		if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prev;
		if (data === undefined) delete process.env.THINKRAIL_DATA_DIR;
		else process.env.THINKRAIL_DATA_DIR = data;
		rmSync(cwd, { recursive: true, force: true });
	}
});
