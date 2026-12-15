#!/usr/bin/env bun

import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseSubcommand } from "./args";
import {
	bundledExtensionFactories,
	bundledSkillsVersion,
	embeddedSkillFiles,
} from "./bundled-extensions.generated";
import { listenLive, sendLive } from "./liveControl";
import { revision } from "./liveRevision.generated";
import { stagingRoot } from "./paths";
import { embeddedRuntimeAssets, runtimeAssetsVersion } from "./runtime-assets.generated";
import { embeddedWebAssets, webAssetsVersion } from "./web-assets.generated";

async function stage(
	kind: string,
	version: string,
	files: { route: string; data: string }[],
): Promise<string> {
	const dir = join(stagingRoot(), kind, version);
	const marker = `${dir}.complete`;
	if (existsSync(marker)) return dir;
	await Promise.all(
		files.map(async (file) => {
			const dest = join(dir, file.route);
			mkdirSync(dirname(dest), { recursive: true });
			await Bun.write(dest, Bun.file(file.data));
		}),
	);
	await Bun.write(marker, version);
	return dir;
}

const operation = Bun.argv[2] ?? "";
if (["--takeover", "--rollback", "--live-status"].includes(operation)) {
	if (Bun.argv.length !== 3) throw new Error("Live control takes no additional arguments");
	try {
		console.log(JSON.stringify(await sendLive(operation, revision)));
	} catch (err) {
		console.error("Live control failed:", String(err));
		process.exit(1);
	}
	process.exit(0);
}
const liveMode = operation === "--live";
if (liveMode && parseSubcommand(Bun.argv.slice(3)))
	throw new Error("--live requires a normal server start");
const activate = liveMode ? listenLive() : undefined;
if (parseSubcommand(Bun.argv.slice(2)) === undefined) {
	const staticDir = await stage("web", webAssetsVersion, embeddedWebAssets);
	const skillsDir = await stage("skills", bundledSkillsVersion, embeddedSkillFiles);
	const runtimeDir = await stage("runtime", runtimeAssetsVersion, embeddedRuntimeAssets);
	const macosTrash = join(runtimeDir, "macos-trash");
	const windowsTrash = join(runtimeDir, "windows-trash.exe");
	if (process.platform !== "win32") chmodSync(macosTrash, 0o755);
	process.env.THINKRAIL_STATIC_DIR ??= staticDir;
	const { registerBundledRuntime } = await import("@thinkrail/server");
	await registerBundledRuntime({
		factories: bundledExtensionFactories,
		skillsDir,
		trashHelpers: { macos: macosTrash, windows: windowsTrash },
	});
}
const { launch } = await import("./bootstrap");
await launch("binary");

if (activate) {
	const { controller } = await import("@thinkrail/server/live");
	const { bindings } = await import("@thinkrail/server/live-bindings");
	activate(controller(revision, bindings));
	console.log("BetterRail live ready");
}
