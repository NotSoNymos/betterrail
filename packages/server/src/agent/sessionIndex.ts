import { Database } from "bun:sqlite";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DiskSessionSnapshot } from "./diskSessionCache";

type Item = { id: string; path: string; snapshot: DiskSessionSnapshot };
type Row = { id: string; path: string; stamp: string; body: string };
type Inspect = (path: string) => Promise<Omit<Item, "path"> | undefined>;

function stamp(path: string) {
	const s = lstatSync(path, { bigint: true });
	if (!s.isFile()) return null;
	return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}

// All paths used for file access originate from this directory, never from SQLite alone.
export class SessionIndex {
	private readonly db: Database;
	private readonly jobs = new Map<string, Promise<void>>();
	private closed = false;
	constructor(root: string) {
		const dir = join(root, "session-index");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
		this.db = new Database(join(dir, "catalog-v1.sqlite"));
		try {
			this.db.exec(`PRAGMA journal_mode=WAL;
 PRAGMA synchronous=NORMAL;
 CREATE TABLE IF NOT EXISTS journal(dir TEXT,cwd TEXT,path TEXT,stamp TEXT,id TEXT,updated INTEGER,attention INTEGER,body TEXT,PRIMARY KEY(dir,cwd,path));
 CREATE INDEX IF NOT EXISTS recent ON journal(dir,cwd,updated DESC);
 CREATE INDEX IF NOT EXISTS alerts ON journal(dir,cwd,attention);
 CREATE INDEX IF NOT EXISTS identity ON journal(dir,cwd,id);`);
		} catch (error) {
			this.db.close();
			throw error;
		}
	}
	markAttention(dir: string, cwd: string, id: string) {
		this.db
			.query("UPDATE journal SET attention=1 WHERE dir=? AND cwd=? AND id=?")
			.run(dir, cwd, id);
	}
	close() {
		this.closed = true;
		this.db.close();
	}
	private valid(dir: string, row: Row) {
		try {
			return (
				dirname(row.path) === dir && row.path.endsWith(".jsonl") && stamp(row.path) === row.stamp
			);
		} catch {
			return false;
		}
	}
	path(dir: string, cwd: string, id: string) {
		const row = this.db
			.query<Row, [string, string, string]>(
				"SELECT path,stamp FROM journal WHERE dir=? AND cwd=? AND id=?",
			)
			.get(dir, cwd, id);
		return row && this.valid(dir, row) ? row.path : undefined;
	}
	rows(dir: string, cwd: string, all = false, recent = false): Item[] {
		const filter =
			all || recent
				? ""
				: " AND (attention=1 OR path=(SELECT path FROM journal WHERE dir=?1 AND cwd=?2 ORDER BY updated DESC LIMIT 1))";
		const rows = this.db
			.query<Row, [string, string]>(
				"SELECT id,path,stamp,body FROM journal WHERE dir=?1 AND cwd=?2" +
					filter +
					(recent ? " ORDER BY updated DESC LIMIT 4" : " ORDER BY updated DESC"),
			)
			.all(dir, cwd);
		return rows.flatMap((row) =>
			this.valid(dir, row) ? [{ id: row.id, path: row.path, snapshot: JSON.parse(row.body) }] : [],
		);
	}
	refresh(
		dir: string,
		cwd: string,
		inspect: Inspect,
		attention: (id: string, snapshot: DiskSessionSnapshot) => boolean,
	) {
		const key = JSON.stringify([dir, cwd]);
		let job = this.jobs.get(key);
		if (!job) {
			job = this.scan(dir, cwd, inspect, attention).finally(() => this.jobs.delete(key));
			this.jobs.set(key, job);
		}
		return job;
	}
	private async scan(
		dir: string,
		cwd: string,
		inspect: Inspect,
		attention: (id: string, snapshot: DiskSessionSnapshot) => boolean,
	) {
		let names: string[];
		try {
			names = await readdir(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			names = [];
		}
		if (this.closed) return;
		const known = new Map(
			this.db
				.query<{ path: string; stamp: string }, [string, string]>(
					"SELECT path,stamp FROM journal WHERE dir=? AND cwd=?",
				)
				.all(dir, cwd)
				.map((r) => [r.path, r.stamp]),
		);
		const save = this.db.prepare("INSERT OR REPLACE INTO journal VALUES(?,?,?,?,?,?,?,?)");
		const remove = this.db.prepare("DELETE FROM journal WHERE dir=? AND cwd=? AND path=?");
		for (let i = 0; i < names.length; i += 24) {
			if (i) await new Promise((resolve) => setTimeout(resolve, 0));
			if (this.closed) return;
			const batch = await Promise.all(
				names.slice(i, i + 24).map(async (name) => {
					if (!name.endsWith(".jsonl")) return;
					const path = join(dir, name);
					try {
						const before = stamp(path);
						if (!before) return;
						if (known.get(path) === before) {
							known.delete(path);
							return;
						}
						const item = await inspect(path);
						if (!item || stamp(path) !== before) return;
						return { ...item, path, stamp: before };
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
						return;
					}
				}),
			);
			if (this.closed) return;
			this.db.transaction(() => {
				for (const item of batch) {
					if (!item) continue;
					const { id, path, snapshot, stamp } = item;
					known.delete(path);
					save.run(
						dir,
						cwd,
						path,
						stamp,
						id,
						snapshot.updatedAt,
						Number(attention(id, snapshot)),
						JSON.stringify(snapshot),
					);
				}
			})();
		}
		this.db.transaction(() => {
			for (const path of known.keys()) remove.run(dir, cwd, path);
		})();
	}
}
