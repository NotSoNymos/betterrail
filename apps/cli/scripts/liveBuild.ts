import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";

const modules = {
	handlers: "host/handlers",
	state: "agent/sessionState",
	history: "history/extract",
	ignored: "git/ignored",
};

export async function generateLive(root: string) {
	const server = join(root, "packages/server/src");
	const bindingsFile = join(server, "liveBindings.generated.ts");
	const revisionFile = join(root, "apps/cli/src/liveRevision.generated.ts");
	const code: Record<string, string> = {};
	const imports: string[] = [];
	const bindings: string[] = [];
	const hot = new Set(Object.values(modules).map((path) => `packages/server/src/${path}.ts`));
	for (const [name, path] of Object.entries(modules)) {
		const result = await Bun.build({
			entrypoints: [join(server, `${path}.ts`)],
			external: ["*"],
			format: "cjs",
			target: "node",
		});
		const output = result.outputs[0];
		if (!output || !result.success) throw new Error(String(result.logs));
		const js = await output.text();
		code[name] = js;
		const props: string[] = [];
		const specs = new Set(
			Array.from(js.matchAll(/require\("([^"]+)"\)/g), (match) => match[1] as string),
		);
		for (const spec of [...specs].sort()) {
			const resolved = spec.startsWith(".")
				? `./${posix.join(dirname(path).replaceAll("\\", "/"), spec)}`
				: spec;
			const id = `dep${imports.length}`;
			imports.push(`import * as ${id} from ${JSON.stringify(resolved)};`);
			props.push(`${JSON.stringify(spec)}:${id}`);
		}
		bindings.push(`${name}:{${props.join(",")}}`);
	}
	const generated = `${imports.join("\n")}\nexport const bindings={${bindings.join(",")}};\n`;
	// Reject mixed engine/ABI changes, including a different import surface.
	const hash = createHash("sha256").update(Bun.version).update(generated);
	const files = ["bun.lock"];
	for (const dir of [
		"packages/server/src",
		"packages/shared/src",
		"packages/contracts/src",
		"apps/cli/src",
		"apps/cli/scripts",
	]) {
		for (const file of new Bun.Glob("**/*.{ts,json}").scanSync({
			cwd: join(root, dir),
			onlyFiles: true,
		})) {
			const path = `${dir}/${file.replaceAll("\\", "/")}`;
			if (!hot.has(path) && !path.endsWith(".test.ts") && !path.endsWith(".generated.ts"))
				files.push(path);
		}
	}
	for (const path of files.sort())
		hash
			.update(path)
			.update("\0")
			.update(readFileSync(join(root, path)))
			.update("\0");
	const revision = { engine: hash.digest("hex"), code };
	writeFileSync(revisionFile, `export const revision=${JSON.stringify(revision)};\n`);
	writeFileSync(bindingsFile, generated);
	return () => {
		rmSync(revisionFile, { force: true });
		rmSync(bindingsFile, { force: true });
	};
}
