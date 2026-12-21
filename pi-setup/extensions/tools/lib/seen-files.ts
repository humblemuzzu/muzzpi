/**
 * When each session last saw a file's contents (read, or its own edit/write),
 * so an edit that misses can say "the file changed after you read it" instead
 * of leaving the agent to guess. read and edit/write share this module because
 * they load in the same extension; a separate extension would see an empty map.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

interface Seen {
	mtimeMs: number;
	at: number;
	size?: number;
	hash?: string;
}

const MAX_ENTRIES = 5000;
const MAX_HASH_BYTES = 2 * 1024 * 1024;
const seen = new Map<string, Seen>();
const key = (session: string, file: string) => `${session}\0${path.resolve(file)}`;

function hashFile(file: string, size: number): string | undefined {
	if (size > MAX_HASH_BYTES) return undefined;
	try {
		return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
	} catch {
		return undefined;
	}
}

export function markSeen(session: string, file: string): void {
	try {
		const st = fs.statSync(file);
		const entry: Seen = { mtimeMs: st.mtimeMs, at: Date.now(), size: st.size, hash: hashFile(file, st.size) };
		const id = key(session, file);
		seen.delete(id);
		seen.set(id, entry);
		if (seen.size > MAX_ENTRIES) seen.delete(seen.keys().next().value!);
	} catch {
		// a file that cannot be stat'ed has nothing to compare against later.
	}
}

/** whether this session has read or written the file at all */
export function hasSeen(session: string, file: string): boolean {
	return seen.has(key(session, file));
}

/** when the file was modified and when this session last saw it, if it changed since. */
export function changedSinceSeen(session: string, file: string): { seenAt: number; modifiedAt: number } | undefined {
	const entry = seen.get(key(session, file));
	if (!entry) return undefined;
	try {
		const st = fs.statSync(file);
		if (st.mtimeMs === entry.mtimeMs) return undefined;
		if (entry.hash !== undefined && st.size === entry.size) {
			const currentHash = hashFile(file, st.size);
			if (currentHash === entry.hash) {
				entry.mtimeMs = st.mtimeMs;
				return undefined;
			}
		}
		return { seenAt: entry.at, modifiedAt: st.mtimeMs };
	} catch {
		return undefined;
	}
}
