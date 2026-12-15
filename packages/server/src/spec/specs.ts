import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type {
	SpecGraphNode,
	SpecGraphSnapshot,
	WorkspaceFsChangedPayload,
} from "@thinkrail/contracts";
import {
	FIELDS,
	indexSections,
	list,
	type SectionIndex,
	type SpecContentEntry,
	SpecIndex,
	type SpecSectionHit,
	scalar,
	searchSpecs,
} from "pi-spec-graph/core";
import { loadWorkspaces } from "../persistence";
import { watchExclusions } from "../watch";

export interface SpecSnapshotEntry {
	readonly path: string;
	readonly id: string;
	readonly title: string;
	readonly type: string;
	readonly content: string;
}

const SNAPSHOT_TTL_MS = 60_000;
const SNAPSHOT_ROOTS = 8;

type Root = {
	index: SpecIndex;
	cached?: {
		at: number;
		graph: SpecGraphSnapshot;
		entries: readonly SpecSnapshotEntry[];
		contents: SpecContentEntry[];
	};
	dirty: boolean;
	possibleFolders: Set<string>;
	pending: Promise<void> | null;
	wantSections: boolean;
};
const roots = new Map<string, Root>();
const MAX_SECTION_INDEX_ROOTS = 4;
const sectionIndexes = new Map<string, SectionIndex>();
function rootFor(path: string): Root {
	const state = roots.get(path) ?? {
		index: new SpecIndex(path),
		dirty: true,
		possibleFolders: new Set<string>(),
		pending: null,
		wantSections: false,
	};
	roots.delete(path);
	roots.set(path, state);
	prune();
	return state;
}

function prune() {
	for (const [path, state] of roots) {
		if (roots.size <= SNAPSHOT_ROOTS) break;
		if (!state.pending && state.cached) evictSpecRoot(path);
	}
}
function snapshotOf(entries: readonly SpecContentEntry[]): SpecSnapshotEntry[] {
	return entries.map((entry) => {
		const id = scalar(entry.frontmatter, FIELDS.id) ?? "";
		return {
			path: entry.path,
			id,
			title: scalar(entry.frontmatter, FIELDS.title) ?? id,
			type: scalar(entry.frontmatter, FIELDS.type) ?? "",
			content: entry.content,
		};
	});
}

function storeSections(root: string, entries: readonly SpecContentEntry[]): void {
	const next = indexSections(entries, sectionIndexes.get(root));
	sectionIndexes.delete(root);
	sectionIndexes.set(root, next);
	for (const oldest of sectionIndexes.keys()) {
		if (sectionIndexes.size <= MAX_SECTION_INDEX_ROOTS) break;
		sectionIndexes.delete(oldest);
	}
}

export interface SpecSnapshot {
	readonly entries: readonly SpecSnapshotEntry[];
	readonly built: boolean;
	readonly rebuilding: Promise<void> | null;
}

async function refresh(root: string, state: Root, now: number) {
	const before = state.cached;
	const possible = [...state.possibleFolders];
	state.possibleFolders.clear();
	const scan = state.dirty || !before || now - before.at >= SNAPSHOT_TTL_MS;
	state.dirty = false;
	const skip = scan || possible.length > 0 ? watchExclusions(root) : () => false;
	if (
		scan ||
		(
			await Promise.all(
				possible.map(
					async (path) =>
						!skip(path) && (await lstat(join(root, path)).catch(() => null))?.isDirectory(),
				),
			)
		).some(Boolean)
	) {
		const snapshot = await state.index.readAsync(skip);
		if (roots.get(root) !== state) return;
		const contents = snapshot.contentEntries();
		state.cached = {
			at: now,
			graph: toWire(snapshot.graph()),
			entries: snapshotOf(contents),
			contents,
		};
	}
	if (
		roots.get(root) === state &&
		state.cached &&
		(state.wantSections || (state.cached !== before && sectionIndexes.has(root)))
	) {
		storeSections(root, state.cached.contents);
		state.wantSections = false;
	}
}

function rebuild(root: string, state: Root, now: number): Promise<void> | null {
	if (state.pending) return state.pending;
	if (
		state.cached &&
		!state.dirty &&
		!state.wantSections &&
		state.possibleFolders.size === 0 &&
		now - state.cached.at < SNAPSHOT_TTL_MS
	)
		return null;
	state.pending = refresh(root, state, now)
		.then(async () => {
			if (
				roots.get(root) === state &&
				(state.dirty || state.wantSections || state.possibleFolders.size)
			)
				await refresh(root, state, Date.now());
		})
		.catch(() => {
			state.dirty = true;
		})
		.finally(() => {
			state.pending = null;
			prune();
		});
	return state.pending;
}

export function specSnapshot(root: string, now = Date.now()): SpecSnapshot {
	const state = rootFor(root);
	return {
		entries: state.cached?.entries ?? [],
		built: !!state.cached,
		rebuilding: rebuild(root, state, now),
	};
}
export interface SpecSections {
	readonly built: boolean;
	readonly rebuilding: Promise<void> | null;
	search(query: string, limit: number): { hits: readonly SpecSectionHit[]; total: number };
}

const NO_SECTIONS = { hits: [], total: 0 };

export function specSections(root: string, now = Date.now()): SpecSections {
	const state = rootFor(root);
	const index = sectionIndexes.get(root);
	if (!index) state.wantSections = true;
	else {
		sectionIndexes.delete(root);
		sectionIndexes.set(root, index);
	}
	return {
		built: !!index,
		rebuilding: rebuild(root, state, now),
		search: (query, limit) => (index ? searchSpecs(index, query, { limit }) : NO_SECTIONS),
	};
}

export function invalidateSpecSnapshot(
	root: string,
	changes?: Pick<WorkspaceFsChangedPayload, "paths" | "truncated">,
) {
	const state = roots.get(root);
	if (!state || state.dirty) return;
	if (!changes || changes.truncated) {
		state.dirty = true;
		return;
	}
	for (const path of changes.paths) {
		if (
			path.endsWith(".md") ||
			path === ".thinkrail/watch-exclude" ||
			state.cached?.entries.some((e) => e.path.startsWith(`${path}/`)) ||
			state.possibleFolders.size >= 100
		) {
			state.dirty = true;
			return;
		}
		state.possibleFolders.add(path);
	}
}

export function evictSpecRoot(root: string) {
	roots.delete(root);
	sectionIndexes.delete(root);
}

async function graphOf(root: string, policy: "cached" | "revalidate" = "cached") {
	const state = rootFor(root);
	if (policy === "revalidate" && !state.pending) state.dirty = true;
	await rebuild(root, state, Date.now());
	return state.cached?.graph ?? { nodes: [] };
}
export async function projectHasSpecs(root: string): Promise<boolean> {
	return (await graphOf(root, "revalidate")).nodes.some((n) => n.type !== "task-spec");
}

export async function specGraph(workspaceId: string): Promise<SpecGraphSnapshot> {
	const ws = loadWorkspaces().find((w) => w.id === workspaceId);
	if (!ws) throw new Error(`Unknown workspace: ${workspaceId}`);
	return graphOf(ws.worktreePath);
}

function toWire(graph: import("pi-spec-graph/core").SpecGraph): SpecGraphSnapshot {
	const nodes: SpecGraphNode[] = [...graph.nodes.values()].map((node) => {
		const status = scalar(node.frontmatter, FIELDS.status);
		const parent = scalar(node.frontmatter, FIELDS.parent);
		return {
			id: node.id,
			type: node.type,
			title: node.title ?? node.id,
			...(status !== undefined ? { status } : {}),
			path: node.path,
			...(parent !== undefined ? { parent } : {}),
			dependsOn: list(node.frontmatter, FIELDS.dependsOn),
			references: list(node.frontmatter, FIELDS.references),
			implements: list(node.frontmatter, FIELDS.implements),
			tags: list(node.frontmatter, FIELDS.tags),
		};
	});
	return { nodes };
}
