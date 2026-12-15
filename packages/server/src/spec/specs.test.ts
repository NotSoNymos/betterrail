import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	evictSpecRoot,
	invalidateSpecSnapshot,
	projectHasSpecs,
	specGraph,
	specSections,
	specSnapshot,
} from "./specs";

let dataDir: string;
let worktree: string;
const savedDataDir = process.env.THINKRAIL_DATA_DIR;

beforeEach(() => {
	dataDir = mkdtempSync(join(tmpdir(), "trpi-spec-test-"));
	process.env.THINKRAIL_DATA_DIR = dataDir;
	worktree = join(dataDir, "worktree");
	mkdirSync(worktree);
	writeFileSync(
		join(dataDir, "workspaces.json"),
		JSON.stringify([
			{
				id: "ws1",
				projectId: "p1",
				name: "ws",
				branch: "b",
				worktreePath: worktree,
				baseBranch: "main",
			},
		]),
	);
	evictSpecRoot(worktree);
});

afterEach(() => {
	rmSync(dataDir, { recursive: true, force: true });
	if (savedDataDir === undefined) delete process.env.THINKRAIL_DATA_DIR;
	else process.env.THINKRAIL_DATA_DIR = savedDataDir;
});

function writeSpec(rel: string, frontmatter: string): void {
	mkdirSync(join(worktree, rel, ".."), { recursive: true });
	writeFileSync(join(worktree, rel), `---\n${frontmatter}\n---\n\n## Body\n\nProse.\n`);
}

test("maps spec files to wire DTOs (title falls back to id; absent status/parent are omitted)", async () => {
	writeSpec("SPEC.md", "id: root-spec\ntype: goal-and-requirements\ntitle: Root\ntags: [v1]");
	writeSpec(
		"module-a/SPEC.md",
		"id: mod-a\ntype: module-design\nstatus: active\nparent: root-spec\ndepends-on: [root-spec]",
	);
	writeFileSync(join(worktree, "README.md"), "# not a spec\n");

	const { nodes } = await specGraph("ws1");
	expect(nodes.map((n) => n.id).sort()).toEqual(["mod-a", "root-spec"]);

	const root = nodes.find((n) => n.id === "root-spec");
	expect(root?.title).toBe("Root");
	expect(root?.path).toBe("SPEC.md");
	expect(root?.tags).toEqual(["v1"]);
	expect(Object.hasOwn(root ?? {}, "status")).toBe(false);
	expect(Object.hasOwn(root ?? {}, "parent")).toBe(false);

	const modA = nodes.find((n) => n.id === "mod-a");
	expect(modA?.title).toBe("mod-a");
	expect(modA?.status).toBe("active");
	expect(modA?.parent).toBe("root-spec");
	expect(modA?.dependsOn).toEqual(["root-spec"]);
	expect(modA?.path).toBe("module-a/SPEC.md");
});

test("throws for an unknown workspace", async () => {
	await expect(specGraph("nope")).rejects.toThrow("Unknown workspace: nope");
});

test("projectHasSpecs ignores ephemeral task-specs — only a durable spec signals 'set up'", async () => {
	const root = mkdtempSync(join(tmpdir(), "trpi-proj-test-"));
	try {
		writeFileSync(
			join(root, "TASK-x.md"),
			"---\nid: task-x\ntype: task-spec\ntitle: Scratch\n---\n\n## Body\n",
		);
		expect(await projectHasSpecs(root)).toBe(false);

		writeFileSync(
			join(root, "SPEC.md"),
			"---\nid: real\ntype: module-design\ntitle: Real\n---\n\n## Body\n",
		);
		expect(await projectHasSpecs(root)).toBe(true);
		rmSync(join(root, "SPEC.md"));
		expect(await projectHasSpecs(root)).toBe(false);
		evictSpecRoot(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("revalidates after markdown changes", async () => {
	writeSpec("SPEC.md", "id: root-spec\ntype: goal-and-requirements\ntitle: Root");
	expect((await specGraph("ws1")).nodes).toHaveLength(1);

	writeSpec("module-b/SPEC.md", "id: mod-b\ntype: module-design\ntitle: Mod B\nparent: root-spec");
	invalidateSpecSnapshot(worktree, { paths: ["module-b/SPEC.md"], truncated: false });
	expect((await specGraph("ws1")).nodes.map((n) => n.id).sort()).toEqual(["mod-b", "root-spec"]);
});

test("evictSpecRoot drops the cached index; a later read rebuilds cleanly", async () => {
	writeSpec("SPEC.md", "id: root-spec\ntype: goal-and-requirements\ntitle: Root");
	expect((await specGraph("ws1")).nodes).toHaveLength(1);

	evictSpecRoot(worktree);
	expect((await specGraph("ws1")).nodes.map((n) => n.id)).toEqual(["root-spec"]);
});

const snapshotIds = (root: string) => specSnapshot(root).entries.map((entry) => entry.id);

test("a spec snapshot builds off the request, and a change is rebuilt only when it is read", async () => {
	evictSpecRoot(worktree);
	writeSpec("SPEC.md", "id: root\ntype: module-design\ntitle: Root");
	expect(specSnapshot(worktree)).toMatchObject({ entries: [], built: false });
	await specSnapshot(worktree).rebuilding;
	expect(specSnapshot(worktree)).toMatchObject({ built: true, rebuilding: null });
	expect(snapshotIds(worktree)).toEqual(["root"]);

	writeSpec("auth/SPEC.md", "id: auth\ntype: module-design\ntitle: Auth");
	invalidateSpecSnapshot(worktree);
	expect(specSnapshot(worktree).rebuilding).not.toBeNull();
	expect(snapshotIds(worktree)).toEqual(["root"]);
	await specSnapshot(worktree).rebuilding;
	expect(snapshotIds(worktree).sort()).toEqual(["auth", "root"]);
});

test("an evicted root is never brought back by a build still pending for it", async () => {
	evictSpecRoot(worktree);
	writeSpec("SPEC.md", "id: root\ntype: module-design\ntitle: Root");
	const pending = specSnapshot(worktree).rebuilding;
	evictSpecRoot(worktree);
	await pending;
	expect(specSnapshot(worktree)).toMatchObject({ entries: [], built: false });
	await specSnapshot(worktree).rebuilding;
	expect(snapshotIds(worktree)).toEqual(["root"]);
	evictSpecRoot(worktree);
});

test("section search builds its index off the request, then ranks sections and follows edits", async () => {
	writeFileSync(
		join(worktree, "SPEC.md"),
		"---\nid: root\ntype: module-design\ntitle: Root\n---\n## Session titles\nrenameSession writes the chat title.\n",
	);
	const cold = specSections(worktree);
	expect(cold.built).toBe(false);
	expect(cold.search("rename title", 5)).toEqual({ hits: [], total: 0 });
	await cold.rebuilding;
	const ready = specSections(worktree);
	expect(ready).toMatchObject({ built: true, rebuilding: null });
	expect(
		ready.search("rename title", 5).hits.map((hit) => [hit.path, hit.heading, hit.line]),
	).toEqual([["SPEC.md", "Session titles", 6]]);

	mkdirSync(join(worktree, "zoo"));
	writeFileSync(
		join(worktree, "zoo", "SPEC.md"),
		"---\nid: zoo\ntype: module-design\ntitle: Zoo\n---\n## Zebra\nA zebra crossing.\n",
	);
	invalidateSpecSnapshot(worktree);
	const stale = specSections(worktree);
	expect(stale.built).toBe(true);
	expect(stale.rebuilding).not.toBeNull();
	expect(stale.search("zebra", 5).hits).toEqual([]);
	await stale.rebuilding;
	expect(
		specSections(worktree)
			.search("zebra", 5)
			.hits.map((hit) => hit.path),
	).toEqual(["zoo/SPEC.md"]);
});

test("graph, project and palette coalesce and skip exact background exclusions", async () => {
	mkdirSync(join(worktree, ".thinkrail"));
	writeFileSync(
		join(worktree, ".thinkrail/watch-exclude"),
		"artifacts/heavy/\n# comment\n../bad\n",
	);
	writeSpec("artifacts/heavy/SPEC.md", "id: hidden\ntype: module-design");
	writeSpec("artifacts/heavy-old/SPEC.md", "id: visible\ntype: module-design");
	const cold = specSnapshot(worktree);
	const graph = specGraph("ws1");
	expect(specSections(worktree).rebuilding).toBe(cold.rebuilding);
	expect(await projectHasSpecs(worktree)).toBe(true);
	const first = await graph;
	expect(first.nodes.map((n) => n.id)).toEqual(["visible"]);
	expect(snapshotIds(worktree)).toEqual(["visible"]);
	expect(await specGraph("ws1")).toBe(first);
	writeFileSync(join(worktree, "x.ts"), "");
	invalidateSpecSnapshot(worktree, { paths: ["x.ts"], truncated: false });
	expect(await specGraph("ws1")).toBe(first);
	writeFileSync(join(worktree, ".thinkrail/watch-exclude"), "");
	invalidateSpecSnapshot(worktree, { paths: [".thinkrail/watch-exclude"], truncated: false });
	expect((await specGraph("ws1")).nodes).toHaveLength(2);
});
test("folder changes, overflow, TTL and mid-flight changes revalidate the snapshot", async () => {
	const first = specGraph("ws1");
	writeSpec("docs.v2/SPEC.md", "id: doc\ntype: module-design");
	invalidateSpecSnapshot(worktree, { paths: ["docs.v2/SPEC.md"], truncated: false });
	expect((await first).nodes).toHaveLength(1);
	writeSpec("added.v1/SPEC.md", "id: second\ntype: module-design");
	invalidateSpecSnapshot(worktree, { paths: ["added.v1"], truncated: false });
	expect((await specGraph("ws1")).nodes).toHaveLength(2);
	rmSync(join(worktree, "docs.v2"), { recursive: true });
	invalidateSpecSnapshot(worktree, { paths: ["docs.v2"], truncated: false });
	expect((await specGraph("ws1")).nodes).toHaveLength(1);
	writeSpec("again.md", "id: again\ntype: module-design");
	invalidateSpecSnapshot(worktree, { paths: [], truncated: true });
	expect((await specGraph("ws1")).nodes).toHaveLength(2);
	writeSpec("missed.md", "id: missed\ntype: module-design");
	await specSnapshot(worktree, Date.now() + 61000).rebuilding;
	expect(snapshotIds(worktree)).toHaveLength(3);
});
