import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionIndex } from "./sessionIndex";

test("session index survives restart, shares scans, verifies stamps and isolates workspaces", async () => {
	const root = mkdtempSync(join(tmpdir(), "br-index-"));
	let index = new SessionIndex(root);
	try {
		const files = [
			join(root, "one.jsonl"),
			join(root, "two.jsonl"),
			join(root, "three.jsonl"),
		] as const;
		for (const path of files) writeFileSync(path, "a");
		symlinkSync(files[0], join(root, "link.jsonl"));
		let count = 0;
		const inspect = async (path: string) => {
			count++;
			const n = files.findIndex((file) => file === path);
			return {
				id: String(n),
				snapshot: { entries: [], title: "title", messageCount: 2, lastActivityAt: 1, updatedAt: n },
			};
		};
		const refresh = () => index.refresh(root, "cwd", inspect, (id) => id === "0");
		await Promise.all([refresh(), refresh()]);
		expect(count).toBe(3);
		expect(index.rows(root, "cwd").map((r) => r.id)).toEqual(["2", "0"]);
		expect(index.rows(root, "foreign", true)).toHaveLength(0);
		index.close();
		index = new SessionIndex(root);
		await refresh();
		expect(count).toBe(3);
		expect(index.path(root, "cwd", "0")).toBe(files[0]);
		writeFileSync(files[0], "b");
		rmSync(files[2]);
		expect(index.path(root, "cwd", "0")).toBeUndefined();
		expect(index.rows(root, "cwd", true)).toHaveLength(1);
		await refresh();
		expect(count).toBe(4);
		expect(index.rows(root, "cwd", true)).toHaveLength(2);
	} finally {
		index.close();
		rmSync(root, { recursive: true, force: true });
	}
});
