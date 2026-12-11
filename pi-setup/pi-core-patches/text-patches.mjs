#!/usr/bin/env node
// Small edits to pi's own files, for speed only: pi is correct without them. Each file is edited only
// when it is byte for byte the stock copy the edit was derived on; any other copy is left alone.
//
//   node pi-setup/pi-core-patches/text-patches.mjs --pkg <pi package dir>            apply
//   node pi-setup/pi-core-patches/text-patches.mjs --pkg <pi package dir> --check    report, change nothing
//   node pi-setup/pi-core-patches/text-patches.mjs --pkg <pi package dir> --revert   put the stock files back
//   node pi-setup/pi-core-patches/text-patches.mjs --drift <unpacked pi package dir> which edits a pi release no longer fits
//
// Exit codes: 0 every patch applied · 1 a patch is missing or does not fit · 2 usage.
// Re-deriving after a pi update: diff the old and new stock file, redo the edits on the new one, set `stock`
// to its sha256, then run the test named by the patch.

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MARK = "LOCAL PATCH (muzzpi)";
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

export const PATCHES = [
	{
		id: "tool-row-result",
		what: "a finished tool row keeps only what it draws, not the up to 1 MiB of structuredContent",
		test: "cd pi-setup/extensions/tools && bun test text-patches.test.ts",
		package: "@earendil-works/pi-coding-agent",
		file: "dist/modes/interactive/interactive-mode.js",
		stock: "4d578bbc878dfb5a4db45dd3e30c46257e6e823141e86167b95c610dd1c63d7e",
		edits: [
			[
				"component.updateResult({ ...event.result, isError: event.isError, durationMs: event.durationMs });",
				`component.updateResult({ content: event.result.content, details: event.result.details, isError: event.isError, durationMs: event.durationMs }); // ${MARK}`,
			],
		],
	},
];

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

function packageDir(pkg, name) {
	if (name === PI_PACKAGE) return pkg;
	for (let dir = pkg; dir !== dirname(dir); dir = dirname(dir)) {
		const candidate = join(dir, "node_modules", name);
		if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
	}
	return undefined;
}

const version = (dir) => {
	try {
		return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
	} catch {
		return undefined;
	}
};

export function patched(patch, stock) {
	let text = stock;
	for (const [from, to] of patch.edits) {
		const at = text.indexOf(from);
		if (at < 0 || text.indexOf(from, at + 1) >= 0) return undefined;
		text = text.slice(0, at) + to + text.slice(at + from.length);
	}
	return text;
}

/** One patch's state in the pi at `pkg`: applied, stock (applicable), or why it cannot be applied. */
export function inspect(patch, pkg) {
	const dir = packageDir(pkg, patch.package);
	if (!dir) return { state: "missing", detail: `${patch.package} not found above ${pkg}` };
	const file = join(dir, patch.file);
	if (!existsSync(file)) return { state: "missing", detail: `${file} not found` };
	for (const [dep, want] of Object.entries(patch.requires ?? {})) {
		const depDir = packageDir(dir, dep);
		const have = depDir && version(depDir);
		if (have !== want) return { state: "drift", file, detail: `needs ${dep} ${want}, found ${have ?? "none"}` };
	}
	const text = readFileSync(file, "utf8");
	const stockCopy = existsSync(`${file}.stock`) ? readFileSync(`${file}.stock`, "utf8") : undefined;
	const stock = sha256(text) === patch.stock ? text : stockCopy !== undefined && sha256(stockCopy) === patch.stock ? stockCopy : undefined;
	if (!stock) return { state: "drift", file, detail: `not the stock file this patch was derived on (sha256 ${patch.stock.slice(0, 12)}…)` };
	const result = patched(patch, stock);
	if (result === undefined) return { state: "drift", file, detail: "an edit does not match the stock file once" };
	if (text === result) return { state: "applied", file };
	if (text === stock) return { state: "stock", file, stock, result };
	// an earlier version of our own edit, over the stock copy kept beside it
	if (stock === stockCopy && text.includes(MARK)) return { state: "stale", file, stock, result };
	return { state: "drift", file, detail: "neither the stock file nor this patch's result" };
}

function apply(pkg) {
	let failed = 0;
	for (const patch of PATCHES) {
		const found = inspect(patch, pkg);
		if (found.state === "stock" || found.state === "stale") {
			writeFileSync(`${found.file}.stock`, found.stock);
			const tmp = `${found.file}.muzzpi-${process.pid}`;
			writeFileSync(tmp, found.result);
			renameSync(tmp, found.file);
			found.state = "patched";
		}
		if (found.state !== "applied" && found.state !== "patched") failed++;
		console.log(`${found.state.padEnd(8)} ${patch.id}  ${found.file ?? patch.file}${found.detail ? `: ${found.detail}` : ""}`);
	}
	return failed ? 1 : 0;
}

function check(pkg) {
	let failed = 0;
	for (const patch of PATCHES) {
		const found = inspect(patch, pkg);
		if (found.state !== "applied") failed++;
		console.log(`${found.state === "applied" ? "applied" : "MISSING"}  ${patch.id} (${patch.what})  ${found.file ?? patch.file}${found.detail ? `: ${found.detail}` : ""}`);
	}
	return failed ? 1 : 0;
}

function revert(pkg) {
	for (const patch of PATCHES) {
		const found = inspect(patch, pkg);
		if (found.state === "applied" && existsSync(`${found.file}.stock`)) {
			copyFileSync(`${found.file}.stock`, found.file);
			console.log(`reverted ${found.file}`);
		}
	}
	return 0;
}

// For update-pi.sh, before installing: the release's own files, and its pi-tui's, fetched with npm pack.
function drift(newPkg) {
	const deps = JSON.parse(readFileSync(join(newPkg, "package.json"), "utf8")).dependencies ?? {};
	const work = mkdtempSync("/tmp/pi-text-drift.");
	let changed = 0;
	try {
		for (const patch of PATCHES) {
			let dir = newPkg;
			if (patch.package !== PI_PACKAGE) {
				const spec = `${patch.package}@${deps[patch.package]}`;
				const out = join(work, patch.package.replace("/", "+"));
				if (!existsSync(out)) {
					const pack = spawnSync("sh", ["-c", `mkdir -p '${out}' && cd '${out}' && npm pack '${spec}' --silent >/dev/null && tar -xzf ./*.tgz`], { encoding: "utf8" });
					if (pack.status !== 0) {
						console.log(`unknown  ${patch.id}  ${patch.package}/${patch.file}: npm pack ${spec} failed`);
						changed++;
						continue;
					}
				}
				dir = join(out, "package");
			}
			const file = join(dir, patch.file);
			const fits = existsSync(file) && sha256(readFileSync(file)) === patch.stock;
			if (!fits) changed++;
			console.log(`${fits ? "fits   " : "DRIFT  "}  ${patch.id}  ${patch.package}/${patch.file}`);
		}
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
	return changed ? 1 : 0;
}

function main(argv) {
	const value = (flag) => {
		const at = argv.indexOf(flag);
		return at >= 0 ? argv[at + 1] : undefined;
	};
	const pkg = value("--pkg") ?? process.env.PI_PKG_DIR;
	if (value("--drift")) return drift(resolve(value("--drift")));
	if (!pkg) {
		console.error("usage: text-patches.mjs --pkg <pi package dir> [--check | --revert]  |  --drift <unpacked pi package dir>");
		return 2;
	}
	const dir = realpathSync(resolve(pkg));
	if (argv.includes("--check")) return check(dir);
	if (argv.includes("--revert")) return revert(dir);
	return apply(dir);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
	process.exit(main(process.argv.slice(2)));
}
