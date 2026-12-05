import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export const CORE_DIR = join(import.meta.dirname, "core");

/** Every file under `dir` but VERSION.json, by its path relative to `dir`, with its sha256. */
export function hashTree(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (at: string) => {
		for (const entry of readdirSync(at, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const path = join(at, entry.name);
			if (entry.isDirectory()) walk(path);
			else if (entry.name !== "VERSION.json") out[relative(dir, path)] = createHash("sha256").update(readFileSync(path)).digest("hex");
		}
	};
	walk(dir);
	return out;
}
