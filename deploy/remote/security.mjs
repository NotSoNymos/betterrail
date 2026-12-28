import { randomUUID } from "node:crypto";
import { appendFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocket } from "ws";

export function replace(path, value) {
	const tmp = `${path}.${randomUUID()}`;
	writeFileSync(tmp, `${JSON.stringify(value)}\n`, { flag: "wx", mode: 0o600 });
	renameSync(tmp, path);
}

export function logger(root) {
	const file = join(root, "security.log");
	let count = 0,
		last = 0;
	return (event, device) => {
		if (Date.now() - last >= 1000) {
			count = 0;
			last = Date.now();
		}
		if (++count > 16) return;
		try {
			if (statSync(file, { throwIfNoEntry: false })?.size >= 1048576) renameSync(file, `${file}.1`);
			appendFileSync(
				file,
				`${JSON.stringify({ time: new Date().toISOString(), event, device })}\n`,
				{ mode: 0o600 },
			);
		} catch {
			console.error("Security log unavailable");
		}
	};
}

export function projects(port) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?client=client-${randomUUID()}&protocol=151`, {
		perMessageDeflate: false,
		maxPayload: 16777216,
	});
	const timer = setTimeout(() => ws.terminate(), 8000);
	ws.on("error", () => {
		process.exitCode = 1;
	});
	ws.on("close", () => clearTimeout(timer));
	ws.on("open", () => ws.send(JSON.stringify({ id: "m1", method: "project.list", params: {} })));
	ws.on("message", (raw) => {
		try {
			const msg = JSON.parse(raw.toString());
			if (msg.id !== "m1") return;
			for (const p of msg.result)
				console.log(
					JSON.stringify([p.id, p.name, p.kind]).replace(
						/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
						"?",
					),
				);
			ws.terminate();
		} catch {
			process.exitCode = 1;
			ws.terminate();
		}
	});
}
