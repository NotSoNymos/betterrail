#!/usr/bin/env bun

import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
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

const build = { ...revision, web: webAssetsVersion };
function resolveWeb(id: string) {
	if (!/^[a-f0-9]{16}$/.test(id)) throw new Error("Invalid UI version");
	const dir = join(stagingRoot(), "web", id);
	if (readFileSync(`${dir}.complete`, "utf8") !== id || !existsSync(join(dir, "index.html")))
		throw new Error("Incomplete UI");
	return dir;
}
const operation = Bun.argv[2] ?? "";
if (["--live-ui", "--takeover", "--rollback", "--live-status"].includes(operation)) {
	if (Bun.argv.length !== 3) throw new Error("Live control takes no additional arguments");
	try {
		if (operation === "--live-ui" || operation === "--takeover")
			await stage("web", webAssetsVersion, embeddedWebAssets);
		console.log(JSON.stringify(await sendLive(operation, build)));
	} catch (err) {
		console.error("Live control failed:", String(err));
		process.exit(1);
	}
	process.exit(0);
}
const explicit = operation === "--live";
if ((explicit || operation === "--no-live") && parseSubcommand(Bun.argv.slice(3)))
	throw new Error("Live flags require a normal server start");
const liveMode =
	(explicit || (process.platform === "linux" && operation !== "--no-live")) &&
	!parseSubcommand(Bun.argv.slice(2)) &&
	!Bun.argv.slice(2).some((flag) => ["--help", "-h", "-v", "--version"].includes(flag));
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

if (liveMode) {
	try {
		const activate = listenLive();
		const { controller } = await import("@thinkrail/server/live");
		const { bindings } = await import("@thinkrail/server/live-bindings");
		activate(controller(build, bindings, resolveWeb));
		console.log("BetterRail live ready");
	} catch (error) {
		if (explicit) throw error;
		console.warn("Live updates unavailable for this instance:", String(error));
	}
}
