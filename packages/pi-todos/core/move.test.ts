import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TodoStore } from "./store.ts";

test("bulk move preserves metadata, leaves loose input and commits all or nothing", () => {
	const root = mkdtempSync(join(tmpdir(), "move-test-"));
	try {
		const store = new TodoStore(root, "session");
		const a = store.add({ title: "A", group: "One", note: "evidence" });
		const b = store.add({ title: "B", group: "Two" });
		const c = store.add({ title: "C", origin: "user" });
		const before = store.read();
		expect(() => store.move([a.id, c.id], "Open")).toThrow();
		expect(store.read()).toEqual(before);
		store.move([b.id, a.id], "Open");
		expect(store.read().groups.map((g) => g.todos)).toEqual([[a, b]]);
		expect(store.read().todos).toEqual([c]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
