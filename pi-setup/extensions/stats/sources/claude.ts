import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { tokens, type UsageCall } from "../core/call";
import { type ClaudeLedger, claudeEntryUsage, claudeLedgerResidual, claudeStatsArchive, largestLedger, type LedgerTotals, ledgerModelKey, sumTotals } from "../core/readers/claude";
import { callTurn, type PriceBook, type Priced, priceCall } from "../pricing";
import { addAgentRun, addAgentSpend, addCalls, addCompaction, addPrompt, addToolResult, addTurn, bump, cleanText, dayKey, emptyRecord, modelKey, msOf, num, type SessionRecord, textOf, U, U_LEN } from "../record";
import type { FileSpec, LineEnv } from "./files";

/**
 * Claude Code transcripts: `<config>/projects/<project>/<session>.jsonl`, with each sub-agent in
 * `<session>/subagents/agent-<id>.jsonl` beside a `.meta.json` naming its type. Which lines are calls and what they
 * hold is the shared reader's (`core/readers/claude.ts`); Claude Code records no cost, so every call is priced.
 *
 * A response is written once per content block, and forked sub-agents and resumed sessions copy whole responses
 * into other files; every copy keeps `message.id`. Copies made mid-stream carry partial counts, so a response
 * counts once, at the largest value any copy reported per bucket. Tool calls, results and prompts count only in
 * the record that first had the response or the prompt.
 */

export function claudeHome(): string {
	return process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude");
}

const SKIPPED_PROMPTS = /^\s*(<|\[Request interrupted|Caveat: The messages below)/;
/** A response's dedup value: the largest count seen per bucket, then the record's fan-out count for it. */
const SLOTS = 8;
const FANOUT = 6;
const WEB = 7;

function agentType(file: string): string {
	try {
		const meta = JSON.parse(readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8"));
		const name = typeof meta?.agentType === "string" ? cleanText(meta.agentType, 40) : undefined;
		if (name) return name;
	} catch {
		// a transcript without a meta file is still an agent run
	}
	return "subagent";
}

function slotsOf(call: UsageCall): number[] {
	const t = call.tokens;
	return [t.input, t.output, t.cacheRead, t.cacheWrite, t.cacheWrite1h, t.reasoning, 0, call.webSearches];
}

function withSlots(call: UsageCall, s: number[]): UsageCall {
	return { ...call, tokens: tokens(s[0], s[2], s[3], s[4], s[1], s[5]), webSearches: s[WEB] };
}

function minus(a: Priced, b: Priced | undefined): Priced {
	if (!b) return a;
	const c = (k: keyof Priced["cost"]) => a.cost[k] - b.cost[k];
	return { ...a, cost: { input: c("input"), output: c("output"), cacheRead: c("cacheRead"), cacheWrite: c("cacheWrite"), total: c("total") } };
}

function addTranscript(rec: SessionRecord, call: UsageCall): void {
	const own = (rec.claude ??= { transcript: {}, lastMs: 0 });
	const key = ledgerModelKey(call.model);
	own.transcript[key] = sumTotals(own.transcript[key], { ...call.tokens, webSearches: call.webSearches });
	own.lastMs = Math.max(own.lastMs, call.ms);
}

/** What a copy adds beyond the counts already seen: the full call's price less the price of what was counted. */
function addGrowth(rec: SessionRecord, call: UsageCall, before: number[] | undefined, merged: number[], thinking: string, env: LineEnv): void {
	const grown = merged.map((v, i) => (i === FANOUT ? 0 : v - (before?.[i] ?? 0)));
	const priced = minus(priceCall(env.prices, withSlots(call, merged)), before && priceCall(env.prices, withSlots(call, before)));
	const delta = withSlots(call, grown);
	const turn = { ...callTurn(delta, priced), thinking };
	addTranscript(rec, delta);
	if (call.agent === "advisor") {
		if (!before) addAgentRun(rec, dayKey(call.ms), "advisor", call.model, false, 0);
		return addAgentSpend(rec, "advisor", call.model, turn, before ? 0 : 1);
	}
	addTurn(rec, turn, true, before !== undefined);
}

function onAssistant(rec: SessionRecord, entry: any, calls: readonly UsageCall[], ms: number, env: LineEnv): void {
	const thinking = typeof entry.effort === "string" ? entry.effort : "unknown";
	calls.forEach((call, i) => {
		const prior = env.seen.get(call.key);
		const owned = prior === undefined || call.key in rec.dedup;
		const before = prior ? prior.split(",").map(Number) : undefined;
		const merged = slotsOf(call).map((v, k) => (k === FANOUT ? (before?.[k] ?? 0) : Math.max(v, before?.[k] ?? 0)));
		if (!before || merged.some((v, k) => v > (before[k] ?? 0))) addGrowth(rec, call, before, merged, thinking, env);
		if (i === 0 && owned) {
			const blocks: any[] = Array.isArray(entry.message?.content) ? entry.message.content : [];
			const uses = blocks.filter((b) => b?.type === "tool_use" && typeof b.name === "string");
			for (const b of uses) if (typeof b.id === "string") (rec.state.calls ??= {})[b.id] = b.name;
			merged[FANOUT] = addCalls(rec, ms, uses.map((b) => ({ name: b.name as string, args: b.input })), merged[FANOUT]);
		}
		const csv = merged.slice(0, SLOTS).join(",");
		env.seen.set(call.key, csv);
		if (owned) rec.dedup[call.key] = csv;
	});
}

function onUser(rec: SessionRecord, entry: any, ms: number, env: LineEnv): void {
	const content = entry.message?.content;
	if (Array.isArray(content) && content.some((b: any) => b?.type === "tool_result")) {
		const calls = rec.state.calls ?? {};
		for (const b of content) {
			const tool = b?.type === "tool_result" ? calls[b.tool_use_id] : undefined;
			if (!tool) continue;
			delete calls[b.tool_use_id];
			addToolResult(rec, ms, tool, { error: b.is_error === true });
		}
		return;
	}
	if (entry.isMeta || entry.isCompactSummary) return;
	const text = textOf(content);
	if (!text.trim() || SKIPPED_PROMPTS.test(text)) return;
	if (typeof entry.uuid === "string") {
		const key = `u:${entry.uuid}`;
		if (env.seen.has(key)) return;
		env.seen.set(key, "");
		rec.dedup[key] = "";
	}
	addPrompt(rec, ms, text);
}

export function claudeLine(rec: SessionRecord, line: string, env: LineEnv): void {
	let entry: any;
	try {
		entry = JSON.parse(line);
	} catch {
		return;
	}
	if (!entry || typeof entry !== "object") return;
	const st = rec.state;
	st.claude ??= rec.role === "agent" ? { subagent: rec.agentName } : {};
	const usage = claudeEntryUsage(st.claude, entry);
	if (usage.ledger) (rec.claude ??= { transcript: {}, lastMs: 0 }).ledger = usage.ledger;
	if (!rec.cwd && typeof entry.cwd === "string") rec.cwd = entry.cwd;
	if (!rec.id && typeof entry.sessionId === "string") rec.id = entry.sessionId;
	if (entry.type === "ai-title" && typeof entry.aiTitle === "string") rec.name = cleanText(entry.aiTitle) ?? rec.name;
	if (entry.type === "summary" && typeof entry.summary === "string") rec.name ??= cleanText(entry.summary);
	const ms = msOf(entry.timestamp);
	if (!Number.isFinite(ms)) return;
	if (!rec.startMs) rec.startMs = ms;

	if (entry.type === "assistant") onAssistant(rec, entry, usage.calls, ms, env);
	else if (entry.type === "user") onUser(rec, entry, ms, env);
	else if (entry.type === "system" && entry.subtype === "compact_boundary") addCompaction(rec, ms, num(entry.compactMetadata?.preTokens));
}

export function claudeSpec(home = claudeHome()): FileSpec {
	return {
		harness: "claude",
		roots: [path.join(home, "projects")],
		accept: (f) => f.endsWith(".jsonl") && path.basename(f) !== "journal.jsonl",
		create: (f) => {
			const agent = path.basename(path.dirname(f)) === "subagents";
			const rec = emptyRecord("claude", f, agent ? "agent" : "session");
			if (agent) rec.agentName = agentType(f);
			return rec;
		},
		line: (rec, line, env) => claudeLine(rec, line.toString("utf8"), env),
		finish: (rec) => {
			const stem = path.basename(rec.source, ".jsonl");
			if (!rec.id) rec.id = rec.role === "agent" ? path.basename(path.dirname(path.dirname(rec.source))) : stem;
			rec.key = rec.role === "agent" ? `claude:agent:${stem}` : `claude:${stem}`;
		},
	};
}

function addLedgerCall(rec: SessionRecord, call: UsageCall, prices: PriceBook): void {
	const priced = priceCall(prices, call);
	const t = call.tokens;
	bump(rec.usage, `${dayKey(call.ms)}\t${modelKey("anthropic", call.model)}\tunknown`, U_LEN, [
		[U.input, t.input],
		[U.output, t.output],
		[U.cacheRead, t.cacheRead],
		[U.cacheWrite, t.cacheWrite],
		[U.cost, priced.cost.total],
		[U.costInput, priced.cost.input],
		[U.costOutput, priced.cost.output],
		[U.costCacheRead, priced.cost.cacheRead],
		[U.costCacheWrite, priced.cost.cacheWrite],
		[U.estimated, priced.estimated ? priced.cost.total : 0],
		[U.unpriced, priced.unpriced ? 1 : 0],
	]);
}

/**
 * Claude Code's own `stats-cache.json`, for history whose transcripts are gone: only days before the first
 * transcript day are used, so the two sources never overlap.
 */
export async function claudeArchive(prices: PriceBook, firstTranscriptDay: string | undefined, home = claudeHome()): Promise<SessionRecord | undefined> {
	const source = path.join(home, "stats-cache.json");
	const rec = emptyRecord("claude", source, "archive");
	rec.key = "claude:archive";
	rec.id = "archive";
	for (const call of claudeStatsArchive(source, firstTranscriptDay)) addLedgerCall(rec, call, prices);
	return Object.keys(rec.usage).length ? rec : undefined;
}

interface SessionLedger {
	ledgers: Array<{ ledger: ClaudeLedger; cwd: string; source: string }>;
	totals: Map<string, LedgerTotals>;
	lastMs: number;
}

/**
 * Each session's `cost-state` ledger counts every call its process made, including those no transcript line records
 * (web helpers, classifiers, compaction). What its largest ledger holds beyond the session's transcripts, read across
 * every file of the session, is one spend-only record per session, dated at its last call. Derived on each load.
 */
export function claudeResiduals(records: readonly SessionRecord[], prices: PriceBook): SessionRecord[] {
	const sessions = new Map<string, SessionLedger>();
	for (const r of records) {
		if (r.harness !== "claude" || !r.claude) continue;
		const s: SessionLedger = sessions.get(r.id) ?? { ledgers: [], totals: new Map(), lastMs: 0 };
		sessions.set(r.id, s);
		for (const [model, t] of Object.entries(r.claude.transcript)) s.totals.set(model, sumTotals(s.totals.get(model), t));
		s.lastMs = Math.max(s.lastMs, r.claude.lastMs);
		if (r.claude.ledger) s.ledgers.push({ ledger: r.claude.ledger, cwd: r.cwd, source: r.source });
	}
	const out: SessionRecord[] = [];
	for (const [id, s] of sessions) {
		const ledger = largestLedger(s.ledgers.map((l) => l.ledger));
		const from = s.ledgers.find((l) => l.ledger === ledger);
		if (!ledger || !from || s.lastMs === 0) continue;
		const rec = emptyRecord("claude", from.source, "session");
		rec.key = `claude:ledger:${id}`;
		rec.id = id;
		rec.cwd = from.cwd;
		for (const call of claudeLedgerResidual(ledger, s.totals, s.lastMs)) addLedgerCall(rec, call, prices);
		if (Object.keys(rec.usage).length) out.push(rec);
	}
	return out;
}
