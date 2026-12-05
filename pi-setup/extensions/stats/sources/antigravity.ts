import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgyConversation } from "../core/readers/agy";
import { type AgyConversationFiles, agyConversations, readAgyConversation } from "../core/readers/agy-db";
import type { Ledger } from "../ledger";
import { callTurn, type PriceBook, priceCall } from "../pricing";
import { addCompaction, addTurn, emptyRecord, type SessionRecord } from "../record";
import type { Progress } from "./files";
import { cliQuery } from "./sqlite-cli";

/**
 * Antigravity (`agy`): one SQLite database per conversation, plus a brain transcript that also records calls the
 * database may lack; both are read by the shared reader (`core/readers/agy-db.ts`). A conversation is re-read whole
 * when either changes. A sub-agent's conversation is an agent record of the conversation that ran it. agy records
 * no prompts or tool outcomes the reader can attribute, so its records hold usage only.
 */

export function agyHomes(): string[] {
	const gemini = path.join(os.homedir(), ".gemini");
	return [path.join(gemini, "antigravity"), path.join(gemini, "antigravity-cli")];
}

export interface AgyExtra {
	/** Conversation record key → the stamp of the files it was read from. */
	stamps?: Record<string, string>;
}

async function stampOf(file: string | undefined): Promise<string> {
	if (!file) return "-";
	const [st, wal] = await Promise.all([fs.stat(file).catch(() => undefined), fs.stat(`${file}-wal`).catch(() => undefined)]);
	if (!st) return "-";
	return `${st.ino}:${st.size}:${st.mtimeMs}${wal ? `:${wal.size}:${wal.mtimeMs}` : ""}`;
}

function build(files: AgyConversationFiles, read: AgyConversation, prices: PriceBook): SessionRecord {
	const agent = read.subagent && !!read.parentId;
	const rec = emptyRecord("agy", files.db ? files.dbPath : files.transcript!, agent ? "agent" : "session");
	rec.key = `agy:${files.id}`;
	rec.id = agent ? read.parentId : files.id;
	rec.cwd = read.cwd;
	if (agent) rec.agentName = "subagent";
	const calls = [...read.calls].sort((a, b) => a.ms - b.ms);
	rec.startMs = calls[0]?.ms ?? 0;
	for (const call of calls) {
		const turn = callTurn(call, priceCall(prices, call));
		if (call.kind !== "compaction") {
			addTurn(rec, turn);
			continue;
		}
		addTurn(rec, turn, true, true);
		addCompaction(rec, call.ms, rec.state.prevTurn?.context ?? 0);
	}
	return rec;
}

/**
 * Re-reads conversations whose database or transcript changed. A conversation whose database is gone keeps the
 * record read from it: its transcript alone holds less.
 */
export async function ingestAgy(
	ledger: Ledger<AgyExtra> | undefined,
	prices: PriceBook,
	onProgress: (p: Progress) => void,
	signal?: AbortSignal,
	roots = agyHomes(),
): Promise<{ records: SessionRecord[]; extra: AgyExtra; changed: boolean }> {
	const stale = !ledger || ledger.stale;
	const old = ledger?.records ?? [];
	const cached = new Map(old.map((r) => [r.key, r]));
	const stamps = stale ? {} : (ledger.extra?.stamps ?? {});
	const conversations = agyConversations(roots);
	const progress: Progress = { files: conversations.length, parsed: 0, bytes: 0, totalBytes: 0 };
	onProgress(progress);
	const next: Record<string, string> = {};
	const records: SessionRecord[] = [];
	let reread = 0;
	for (const files of conversations) {
		if (signal?.aborted) return { records: old, extra: ledger?.extra ?? {}, changed: false };
		const key = `agy:${files.id}`;
		const prev = cached.get(key);
		const stamp = `${await stampOf(files.db)}|${await stampOf(files.transcript)}`;
		next[key] = stamp;
		if (prev && (stamps[key] === stamp || (!files.db && prev.source === files.dbPath))) {
			records.push(prev);
			continue;
		}
		const file = files.db ?? files.transcript!;
		const st = await fs.stat(file).catch(() => undefined);
		if (!st) continue;
		let read: AgyConversation;
		try {
			read = await readAgyConversation(files.db ? cliQuery(files.db, signal) : undefined, files, st.mtimeMs, []);
		} catch {
			// one unreadable conversation keeps its last record and is retried next time
			if (prev) records.push(prev);
			delete next[key];
			continue;
		}
		records.push(build(files, read, prices));
		reread++;
		progress.parsed++;
		progress.bytes += st.size;
		onProgress(progress);
	}
	const present = new Set(records.map((r) => r.key));
	const all = [...records, ...old.filter((r) => !present.has(r.key))];
	return { records: all, extra: { stamps: next }, changed: reread > 0 || all.length !== old.length || JSON.stringify(next) !== JSON.stringify(stamps) };
}
