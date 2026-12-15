import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, normalize, relative, sep, win32 } from "node:path";
import { buildGraph, type SpecGraph } from "./graph.ts";
import { FIELDS, type Frontmatter, isSpec, parseFile, scalar } from "./parse.ts";
import type { SpecContentEntry } from "./query.ts";

const IGNORED_DIRS = new Set([
	"node_modules",
	".git",
	"dist",
	"build",
	".claude",
	".superpowers",
	".gsd",
	".mockups",
	".playwright-mcp",
]);

export const SPEC_FILE_EXTENSION = ".md";

interface PathSemantics {
	isAbsolute(path: string): boolean;
	relative(from: string, to: string): string;
	sep: string;
}

const NATIVE_PATH_SEMANTICS: PathSemantics = { isAbsolute, relative, sep };

export function hasWindowsNamespaceSyntax(path: string): boolean {
	return win32.parse(path).root !== "" || path.includes(":");
}

export function isPathInsideRoot(
	root: string,
	target: string,
	paths: PathSemantics = NATIVE_PATH_SEMANTICS,
): boolean {
	const rel = paths.relative(root, target);
	return rel !== ".." && !rel.startsWith(`..${paths.sep}`) && !paths.isAbsolute(rel);
}

function isSymlink(target: string): boolean {
	try {
		return lstatSync(target).isSymbolicLink();
	} catch {
		return false;
	}
}

function resolves(target: string): boolean {
	try {
		lstatSync(target);
		return true;
	} catch {
		return false;
	}
}

function directoryEntries(dir: string): string[] | null {
	try {
		return readdirSync(dir);
	} catch {
		return null;
	}
}

function fold(name: string): string {
	return name.normalize("NFC").toLowerCase();
}

function isIgnoredName(name: string): boolean {
	return IGNORED_DIRS.has(fold(name));
}

export type SegmentResolution = { name: string } | { error: string };

export function resolvePathSegment(
	entries: readonly string[],
	segment: string,
	exists: boolean,
): SegmentResolution {
	let name = segment;
	if (exists && !entries.includes(segment)) {
		const folded = fold(segment);
		const [only, ...rest] = entries.filter((entry) => fold(entry) === folded);
		if (only === undefined) {
			return {
				error: `Path component "${segment}" resolves to no entry its parent directory lists`,
			};
		}
		if (rest.length > 0) {
			return {
				error: `Path component "${segment}" matches more than one entry on this filesystem ("${only}", "${rest.join('", "')}")`,
			};
		}
		name = only;
	}
	if (isIgnoredName(name)) {
		return { error: `Path is inside an ignored directory ("${name}") and would not be indexed` };
	}
	return { name };
}

export type SpecPathResolution = { rel: string; abs: string } | { error: string };

export function resolveSpecPath(root: string, path: string): SpecPathResolution {
	if (path.trim() === "") return { error: "Path must not be empty." };
	if (isAbsolute(path)) return { error: `Path must be root-relative, not absolute: ${path}` };
	if (process.platform === "win32" && hasWindowsNamespaceSyntax(path)) {
		return { error: `Path must not use Windows drive or stream syntax: ${path}` };
	}
	if (!path.endsWith(SPEC_FILE_EXTENSION)) {
		return { error: `Spec files must end in ${SPEC_FILE_EXTENSION}: ${path}` };
	}

	const segments = normalize(path).split(sep);
	if (segments.includes("..")) {
		return { error: `Path must stay inside the project root: ${path}` };
	}
	if (!existsSync(root)) return { error: `Project root does not exist: ${root}` };

	let walked = root;
	let walkedExists = true;
	const canonical: string[] = [];
	for (const segment of segments) {
		let entries: readonly string[] = [];
		if (walkedExists) {
			const listed = directoryEntries(walked);
			if (listed === null) {
				return {
					error: `Path passes through a directory the index cannot list: ${path}`,
				};
			}
			entries = listed;
		}
		const exists: boolean = walkedExists && resolves(join(walked, segment));
		const resolution = resolvePathSegment(entries, segment, exists);
		if ("error" in resolution) return { error: `${resolution.error}: ${path}` };
		walked = join(walked, resolution.name);
		if (isSymlink(walked)) {
			return { error: `Path passes through a symlink, which the index never follows: ${path}` };
		}
		canonical.push(resolution.name);
		walkedExists = exists;
	}

	const rel = canonical.join("/");
	if (!rel.endsWith(SPEC_FILE_EXTENSION)) {
		return { error: `Spec files must end in ${SPEC_FILE_EXTENSION}: ${path}` };
	}
	if (!isPathInsideRoot(root, walked)) {
		return { error: `Path must stay inside the project root: ${path}` };
	}
	return { rel, abs: walked };
}

export interface WalkEntry {
	readonly name: string;
	readonly key: string;
	readonly directory: boolean;
}

export function toWalkEntry(name: string, directory: boolean): WalkEntry {
	return { name, key: name.normalize("NFC"), directory };
}

export function compareWalkEntries(a: WalkEntry, b: WalkEntry): number {
	if (a.key !== b.key) return a.key < b.key ? -1 : 1;
	if (a.name !== b.name) return a.name < b.name ? -1 : 1;
	return 0;
}

export interface SpecFileRecord {
	abs: string;
	rel: string;
	content: string;
	frontmatter: Frontmatter;
}

interface CacheEntry {
	rel: string;
	mtimeMs: number;
	size: number;
	content: string;
	frontmatter: Frontmatter | null;
}

function toRel(root: string, abs: string): string {
	return relative(root, abs).split(sep).join("/");
}

function candidatesIn(dirents: Dirent[]): WalkEntry[] {
	const candidates: WalkEntry[] = [];
	for (const dirent of dirents) {
		if (dirent.isDirectory()) {
			if (!IGNORED_DIRS.has(dirent.name)) candidates.push(toWalkEntry(dirent.name, true));
		} else if (dirent.isFile() && dirent.name.endsWith(SPEC_FILE_EXTENSION)) {
			candidates.push(toWalkEntry(dirent.name, false));
		}
	}
	return candidates.sort(compareWalkEntries);
}

function parseEntry(
	root: string,
	abs: string,
	info: { mtimeMs: number; size: number },
	content: string,
): CacheEntry {
	const { frontmatter } = parseFile(content);
	return {
		rel: toRel(root, abs),
		mtimeMs: info.mtimeMs,
		size: info.size,
		content: isSpec(frontmatter) ? content : "",
		frontmatter,
	};
}

function view(specs: SpecFileRecord[]) {
	return {
		graph: () => buildGraph(specs.map((r) => ({ path: r.rel, frontmatter: r.frontmatter }))),
		contentEntries: () =>
			specs.map((r) => ({ path: r.rel, content: r.content, frontmatter: r.frontmatter })),
		recordForId: (id: string) => specs.find((r) => scalar(r.frontmatter, FIELDS.id) === id),
	};
}

type TreeItem = { abs: string; directory: boolean; children?: TreeItem[]; entry?: CacheEntry };

export class SpecIndex {
	private readonly root: string;
	private readonly cache = new Map<string, CacheEntry>();
	private graphCache: SpecGraph | null = null;

	constructor(root: string) {
		this.root = root;
	}

	absPath(rel: string): string {
		return join(this.root, rel);
	}

	private pending: Promise<ReturnType<typeof view>> | undefined;
	private filter: ((path: string) => boolean) | undefined;
	readAsync(skip?: (path: string) => boolean): Promise<ReturnType<typeof view>> {
		if (this.pending && this.filter !== skip) return this.pending.then(() => this.readAsync(skip));
		if (!this.pending) {
			this.filter = skip;
			this.pending = this.scanAsync(skip).finally(() => {
				this.pending = undefined;
				this.filter = undefined;
			});
		}
		return this.pending;
	}

	private async scanAsync(skip?: (path: string) => boolean) {
		const root: TreeItem = { abs: this.root, directory: true };
		const queue = [root];
		const load = async (item: TreeItem) => {
			const { abs } = item;
			if (item.directory) {
				const files = await readdir(abs, { withFileTypes: true }).catch(() => []);
				item.children = [];
				for (const c of candidatesIn(files)) {
					const path = join(abs, c.name);
					if (c.directory && skip?.(toRel(this.root, path))) continue;
					const child = { abs: path, directory: c.directory };
					item.children.push(child);
					queue.push(child);
				}
				return;
			}
			const info = await stat(abs).catch(() => null);
			if (!info?.isFile()) return;
			const cached = this.cache.get(abs);
			if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
				item.entry = cached;
				return;
			}
			const content = await readFile(abs, "utf8").catch(() => null);
			if (content !== null) item.entry = parseEntry(this.root, abs, info, content);
		};
		for (let i = 0; i < queue.length; ) {
			const batch = queue.slice(i, i + 16);
			await Promise.all(batch.map(load));
			i += batch.length;
			if (i % 256 < batch.length) await new Promise<void>((resolve) => setImmediate(resolve));
		}
		const records: SpecFileRecord[] = [];
		const keep = new Set<string>();
		const collect = (item: TreeItem) => {
			if (item.children) for (const child of item.children) collect(child);
			const e = item.entry;
			if (!e) return;
			keep.add(item.abs);
			this.cache.set(item.abs, e);
			if (isSpec(e.frontmatter))
				records.push({ abs: item.abs, rel: e.rel, content: e.content, frontmatter: e.frontmatter });
		};
		collect(root);
		for (const key of this.cache.keys()) if (!keep.has(key)) this.cache.delete(key);
		this.graphCache = null;
		return view(records);
	}

	private *walk(dir: string): Generator<string> {
		let dirents: Dirent[];
		try {
			dirents = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const candidate of candidatesIn(dirents)) {
			const abs = join(dir, candidate.name);
			if (candidate.directory) yield* this.walk(abs);
			else yield abs;
		}
	}

	private scan(): SpecFileRecord[] {
		const seen = new Set<string>();
		const specs: SpecFileRecord[] = [];
		let changed = false;

		for (const abs of this.walk(this.root)) {
			seen.add(abs);
			let stat: import("node:fs").Stats;
			try {
				stat = statSync(abs);
			} catch {
				continue;
			}
			let entry = this.cache.get(abs);
			if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
				let content: string;
				try {
					content = readFileSync(abs, "utf8");
				} catch {
					if (this.cache.delete(abs)) changed = true;
					continue;
				}
				entry = parseEntry(this.root, abs, stat, content);
				this.cache.set(abs, entry);
				changed = true;
			}
			const fm = entry.frontmatter;
			if (isSpec(fm)) {
				specs.push({ abs, rel: entry.rel, content: entry.content, frontmatter: fm });
			}
		}

		for (const abs of [...this.cache.keys()]) {
			if (!seen.has(abs)) {
				this.cache.delete(abs);
				changed = true;
			}
		}

		if (changed) this.graphCache = null;
		return specs;
	}

	graph(): SpecGraph {
		const specs = this.scan();
		if (this.graphCache === null) {
			this.graphCache = view(specs).graph();
		}
		return this.graphCache;
	}

	contentEntries(): SpecContentEntry[] {
		return view(this.scan()).contentEntries();
	}

	recordForId(id: string): SpecFileRecord | undefined {
		return view(this.scan()).recordForId(id);
	}

	pathForId(id: string): string | undefined {
		return this.recordForId(id)?.rel;
	}
}
