import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { CORE_DIR, hashTree } from "./core-version";

test("core/ is Broski's stats core as sync-core.ts copied it, unedited", () => {
	const version = JSON.parse(readFileSync(join(CORE_DIR, "VERSION.json"), "utf8")) as { broski: string; files: Record<string, string> };
	expect(version.broski).toMatch(/^[0-9a-f]{40}(-dirty)?$/);
	expect(hashTree(CORE_DIR)).toEqual(version.files);
});
