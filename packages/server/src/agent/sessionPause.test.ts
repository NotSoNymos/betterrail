import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restorePause, setPaused, waitForResume } from "./sessionPause";

test("pause blocks new tools, is idempotent and restores across session recreation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pause-"));
	try {
		const file = join(dir, "new", "test.jsonl");
		const session = () => ({ sessionManager: { getSessionFile: () => file } });
		const first = session();
		setPaused(first, true);
		setPaused(first, true);
		const restored = session();
		restorePause(restored);
		const writes: string[] = [];
		const edit = waitForResume(restored).then(() => writes.push("edit"));
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(writes).toEqual([]);
		const cancel = new AbortController();
		const aborted = waitForResume(restored, cancel.signal);
		cancel.abort();
		await expect(aborted).rejects.toThrow();
		setPaused(restored, false);
		setPaused(restored, false);
		await edit;
		expect(writes).toEqual(["edit"]);
		const reopened = session();
		restorePause(reopened);
		await waitForResume(reopened);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
