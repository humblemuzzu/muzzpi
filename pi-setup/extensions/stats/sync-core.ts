#!/usr/bin/env bun
// Copies Broski's stats core (packages/bridge/src/stats/core) into ./core and records each file's sha256 and
// the Broski commit in core/VERSION.json. The copy is never edited here: core.test.ts fails on any drift.
// Usage: bun sync-core.ts <broski checkout>
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { CORE_DIR, hashTree } from "./core-version";

const checkout = process.argv[2];
if (!checkout) {
	console.error("usage: bun sync-core.ts <broski checkout>");
	process.exit(2);
}
const source = resolve(checkout, "packages/bridge/src/stats/core");
if (!existsSync(join(source, "call.ts"))) {
	console.error(`no stats core at ${source}`);
	process.exit(1);
}

const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args], { encoding: "utf8" }).trim();
const dirty = git("status", "--porcelain", "--", "packages/bridge/src/stats/core") !== "";
const commit = `${git("rev-parse", "HEAD")}${dirty ? "-dirty" : ""}`;

rmSync(CORE_DIR, { recursive: true, force: true });
cpSync(source, CORE_DIR, { recursive: true });
const files = hashTree(CORE_DIR);
writeFileSync(join(CORE_DIR, "VERSION.json"), `${JSON.stringify({ broski: commit, files }, null, "\t")}\n`);
console.log(`core: ${Object.keys(files).length} files from broski ${commit}`);
