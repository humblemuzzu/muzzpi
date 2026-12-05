import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { UsageCall } from "../core/call";
import { type OpencodeSession, type OpencodeTree, opencodeDatabases, opencodeKeyHolders, opencodeLegacyStamp, opencodeMessageIds, readOpencodeDb, readOpencodeLegacy } from "../core/readers/opencode-db";
import type { SqlQuery } from "../core/sqlite";
import type { Ledger } from "../ledger";
import { callTurn, type PriceBook, priceCall } from "../pricing";
import { addCalls, addCompaction, addPrompt, addToolResult, addTurn, cleanText, emptyRecord, type SessionRecord } from "../record";
import type { Progress } from "./files";
import { type OpencodeDetail, type OpencodePrompt, type OpencodeTool, readOpencodeDetail } from "./opencode-detail";
import { cliQuery } from "./sqlite-cli";

/**
 * OpenCode: which rows are calls, what they hold and which session tree changed is the shared reader's
 * (`core/readers/opencode-db.ts`); tools, prompts and compactions are read here (`opencode-detail.ts`). Each session
 * is a record, a sub-agent's child session an agent record of its root. A tree that changed since a database's
 * watermark is rebuilt whole; a fork's copy of its parent's call shares the call's key and counts once.
 */

export function opencodeHome(): string {
	const xdg = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), ".local", "share");
	return path.join(xdg, "opencode");
}

const LEGACY = "opencode:legacy:";

interface DbMark {
	ino: number;
	watermark: number;
	apart: string[];
}

export interface OpencodeExtra {
	dbs?: Record<string, DbMark>;
	legacyStamp?: string;
}

interface SessionDetail {
	tools: Map<number, OpencodeTool[]>;
	prompts: OpencodePrompt[];
	compactions: number[];
}

function detailOf(detail: OpencodeDetail, id: string): SessionDetail {
	const tools = new Map<number, OpencodeTool[]>();
	for (const t of detail.tools) if (t.session === id) (tools.get(t.messageMs) ?? tools.set(t.messageMs, []).get(t.messageMs)!).push(t);
	return {
		tools,
		prompts: detail.prompts.filter((p) => p.session === id),
		compactions: detail.compactions.filter(([session]) => session === id).map(([, ms]) => ms),
	};
}

function addTools(rec: SessionRecord, tools: OpencodeTool[], ms: number): void {
	let agents = 0;
	for (const t of tools) {
		const at = t.start || ms;
		agents = addCalls(rec, at, [{ name: t.name, args: { command: t.command || undefined, filePath: t.filePath || undefined, input: t.patch || undefined } }], agents);
		const done = t.status === "completed" || t.status === "error";
		addToolResult(rec, at, t.name, { error: t.status === "error", durationMs: done && t.end > t.start ? t.end - t.start : 0, known: done });
	}
}

type Event = { ms: number; order: number; run: () => void };

function callEvent(rec: SessionRecord, call: UsageCall, detail: SessionDetail, prices: PriceBook, seen: Set<string>): Event {
	return {
		ms: call.ms,
		order: 1,
		run: () => {
			const priced = priceCall(prices, call);
			if (call.kind === "ledger") return addTurn(rec, callTurn(call, priced), true, true);
			const tools = detail.tools.get(call.ms) ?? [];
			detail.tools.delete(call.ms);
			if (seen.has(call.key)) return;
			seen.add(call.key);
			rec.dedup[call.key] = "";
			addTurn(rec, callTurn(call, priced));
			addTools(rec, tools, call.ms);
		},
	};
}

function build(session: OpencodeSession, tree: OpencodeTree, source: string, detail: SessionDetail, prices: PriceBook, seen: Set<string>): SessionRecord {
	const rec = emptyRecord("opencode", source, session.agent ? "agent" : "session");
	rec.key = `opencode:${session.id}`;
	rec.id = tree.rootId;
	rec.cwd = tree.dir || session.dir;
	rec.name = session.parent ? undefined : cleanText(session.title);
	rec.startMs = session.created;
	if (session.agent) rec.agentName = cleanText(session.agent, 40) ?? "subagent";
	const events: Event[] = [
		...detail.compactions.map((ms) => ({ ms, order: 0, run: () => addCompaction(rec, ms, rec.state.prevTurn?.context ?? 0) })),
		...detail.prompts.map((p) => ({ ms: p.ms, order: 1, run: () => addPrompt(rec, p.ms, p.text) })),
		...session.calls.map((call) => callEvent(rec, call, detail, prices, seen)),
	];
	events.sort((a, b) => a.ms - b.ms || a.order - b.order);
	for (const e of events) e.run();
	for (const [ms, tools] of [...detail.tools].sort((a, b) => a[0] - b[0])) addTools(rec, tools, ms);
	return rec;
}

interface Changed {
	db: string;
	trees: OpencodeTree[];
	detail: OpencodeDetail;
}

/**
 * A fork copies its parent's calls under their keys, and the oldest session holding a key counts the call. Rebuilding
 * only the changed trees keeps that true unless a rebuilt session is older than a kept session holding one of its
 * calls, or a rebuilt session no longer holds a call another session does. Then the database is read whole.
 */
async function ownersMoved(query: SqlQuery, db: string, trees: readonly OpencodeTree[], old: readonly SessionRecord[]): Promise<boolean> {
	const oldest = new Map<string, number>();
	const rebuilt = new Set<string>();
	for (const tree of trees) {
		for (const s of tree.sessions) {
			rebuilt.add(`opencode:${s.id}`);
			for (const call of s.calls) oldest.set(call.key, Math.min(oldest.get(call.key) ?? Number.POSITIVE_INFINITY, s.created));
		}
	}
	const mine = old.filter((r) => r.source === db);
	const newerHolds = (r: SessionRecord) => Object.keys(r.dedup).some((k) => (oldest.get(k) ?? Number.POSITIVE_INFINITY) < r.startMs);
	if (mine.some((r) => !rebuilt.has(r.key) && newerHolds(r))) return true;
	const lost = mine.filter((r) => rebuilt.has(r.key)).flatMap((r) => Object.keys(r.dedup).filter((k) => !oldest.has(k)));
	if (lost.length === 0) return false;
	const rebuiltIds = new Set([...rebuilt].map((k) => k.slice("opencode:".length)));
	return [...(await opencodeKeyHolders(query, lost))].some((id) => !rebuiltIds.has(id));
}

async function readDb(db: string, ino: number, mark: DbMark | undefined, old: readonly SessionRecord[], signal?: AbortSignal): Promise<{ mark: DbMark; changed?: Changed } | undefined> {
	const query = cliQuery(db, signal);
	const since = mark && mark.ino === ino ? mark.watermark : 0;
	let read = await readOpencodeDb(query, since, mark?.apart ?? [], Date.now());
	if (read && since > 0 && (await ownersMoved(query, db, read.trees, old))) read = await readOpencodeDb(query, 0, read.apart, Date.now());
	if (!read) return undefined;
	const next = { ino, watermark: read.watermark, apart: read.apart };
	const ids = read.trees.flatMap((t) => t.sessions.map((x) => x.id));
	return { mark: next, changed: ids.length ? { db, trees: read.trees, detail: await readOpencodeDetail(query, ids) } : undefined };
}

/** Re-reads only the session trees changed since each database's watermark. Deleted sessions stay in the ledger. */
export async function ingestOpencode(
	ledger: Ledger<OpencodeExtra> | undefined,
	prices: PriceBook,
	onProgress: (p: Progress) => void,
	signal?: AbortSignal,
	home = opencodeHome(),
): Promise<{ records: SessionRecord[]; extra: OpencodeExtra; changed: boolean }> {
	const stale = !ledger || ledger.stale;
	const old = ledger?.records ?? [];
	const marks = stale ? {} : (ledger.extra?.dbs ?? {});
	const progress: Progress = { files: 0, parsed: 0, bytes: 0, totalBytes: 0 };
	const dbs = (await Promise.all(opencodeDatabases(home).map(async (db) => ({ db, st: await fs.stat(db).catch(() => undefined) })))).filter((d) => d.st);
	progress.totalBytes = dbs.reduce((a, d) => a + d.st!.size, 0);
	onProgress(progress);

	const next: Record<string, DbMark> = {};
	const changed: Changed[] = [];
	for (const { db, st } of dbs) {
		if (signal?.aborted) break;
		const read = await readDb(db, st!.ino, marks[db], old, signal);
		if (read) next[db] = read.mark;
		if (read?.changed) changed.push(read.changed);
		progress.parsed++;
		progress.bytes += st!.size;
		onProgress(progress);
	}
	if (signal?.aborted) return { records: old, extra: ledger?.extra ?? {}, changed: false };

	const legacyStamp = opencodeLegacyStamp(home);
	const legacyStale = legacyStamp !== "none" && (stale || legacyStamp !== ledger?.extra?.legacyStamp);
	const rebuilt = new Set(changed.flatMap((c) => c.trees.flatMap((t) => t.sessions.map((x) => `opencode:${x.id}`))));
	const kept = old.filter((r) => !rebuilt.has(r.key) && !(legacyStale && r.key.startsWith(LEGACY)));
	const seen = new Set(kept.flatMap((r) => Object.keys(r.dedup)));

	const sessions = changed.flatMap((c) => c.trees.flatMap((tree) => tree.sessions.map((session) => ({ c, tree, session }))));
	sessions.sort((a, b) => a.session.created - b.session.created);
	const built = sessions.map(({ c, tree, session }) => build(session, tree, c.db, detailOf(c.detail, session.id), prices, seen));
	if (legacyStale) {
		const apart = [...new Set(Object.values(next).flatMap((m) => m.apart))];
		const inDatabases = new Set<string>();
		for (const { db } of dbs) for (const id of await opencodeMessageIds(cliQuery(db, signal))) inDatabases.add(id);
		for (const tree of readOpencodeLegacy(home, apart, inDatabases)) {
			for (const session of tree.sessions) {
				const rec = build(session, tree, path.join(home, "storage"), { tools: new Map(), prompts: [], compactions: [] }, prices, seen);
				rec.key = `${LEGACY}${session.id}`;
				if (Object.keys(rec.usage).length) built.push(rec);
			}
		}
	}

	const live = new Set(built.map((r) => r.key));
	const records = [...built, ...kept.filter((r) => !live.has(r.key))];
	progress.files = records.length;
	onProgress(progress);
	const marksMoved = JSON.stringify(next) !== JSON.stringify(marks);
	return { records, extra: { dbs: next, legacyStamp }, changed: built.length > 0 || legacyStale || marksMoved };
}
