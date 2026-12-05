import { readFileSync } from "node:fs";
import { count, msOf, tokens, type UsageCall, type UsageTokens } from "../call";

/**
 * Claude Code transcripts: `<config>/projects/<project>/<session>.jsonl`, sub-agents in
 * `<session>/subagents/agent-<id>.jsonl`. A response is written once per content block and copied whole into
 * forked sub-agents and resumed sessions; every copy keeps `message.id`, so the id is the call. Copies made
 * mid-stream carry a partial `output_tokens`, so a host keeps, per id, the copy with the most output.
 *
 * Each session file also holds Claude Code's own ledger, `cost-state`: per model, every call the process made,
 * including the ones no transcript line records (web helpers, classifiers, compaction). What the ledger holds
 * beyond the transcript is the session's residual.
 */

export interface ClaudeState {
	sessionId?: string;
	cwd?: string;
	/** Set for a sub-agent transcript: the agent type its `.meta.json` names. */
	subagent?: string;
}

export interface LedgerTotals {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly cacheWrite1h: number;
	readonly webSearches: number;
}

/** A session's last `cost-state`: what Claude Code counted, per model key (see `ledgerModelKey`). */
export interface ClaudeLedger {
	readonly sessionId: string;
	readonly models: Readonly<Record<string, LedgerTotals>>;
}

export interface ClaudeLineUsage {
	readonly calls: readonly UsageCall[];
	readonly ledger: ClaudeLedger | undefined;
}

const NOTHING: ClaudeLineUsage = { calls: [], ledger: undefined };

type Json = Record<string, any>;

/** The ledger keys models by the id that was requested (`claude-opus-4-6[1m]`); transcripts by the id that answered. */
export function ledgerModelKey(model: string): string {
	return model
		.trim()
		.toLowerCase()
		.replace(/\[[^\]]*\]$/, "")
		.replace(/-\d{8}$/, "");
}

function usageTokens(u: Json | undefined): UsageTokens {
	if (!u) return tokens(0, 0, 0, 0, 0, 0);
	return tokens(
		count(u.input_tokens),
		count(u.cache_read_input_tokens),
		count(u.cache_creation_input_tokens),
		count(u.cache_creation?.ephemeral_1h_input_tokens),
		count(u.output_tokens),
		count(u.output_tokens_details?.thinking_tokens),
	);
}

function call(
	key: string,
	ms: number,
	model: string,
	u: Json | undefined,
	state: ClaudeState,
	agent: string | undefined,
	error: boolean,
	storedUsd: number | undefined,
): UsageCall {
	const who = agent ?? state.subagent;
	return {
		key,
		ms,
		provider: "anthropic",
		model,
		tokens: usageTokens(u),
		kind: who ? "subagent" : "main",
		webSearches: count(u?.server_tool_use?.web_search_requests),
		speed: u?.speed === "fast" ? "fast" : "standard",
		geo: u?.inference_geo === "us" ? "us" : "global",
		storedUsd,
		trustStored: false,
		effort: undefined,
		error,
		aborted: false,
		durationMs: 0,
		agent: who,
	};
}

function ledgerOf(entry: Json): ClaudeLedger | undefined {
	const sessionId = typeof entry.sessionId === "string" ? entry.sessionId : "";
	const usage = entry.modelUsage;
	if (!sessionId || !usage || typeof usage !== "object") return undefined;
	const models: Record<string, LedgerTotals> = {};
	for (const [model, raw] of Object.entries(usage as Json)) {
		const u = raw as Json;
		const key = ledgerModelKey(model);
		const prev = models[key];
		models[key] = {
			input: (prev?.input ?? 0) + count(u.inputTokens),
			output: (prev?.output ?? 0) + count(u.outputTokens),
			cacheRead: (prev?.cacheRead ?? 0) + count(u.cacheReadInputTokens),
			cacheWrite: (prev?.cacheWrite ?? 0) + count(u.cacheCreationInputTokens),
			cacheWrite1h: (prev?.cacheWrite1h ?? 0) + count(u.cacheCreationEphemeral1hInputTokens),
			webSearches: (prev?.webSearches ?? 0) + count(u.webSearchRequests),
		};
	}
	return { sessionId, models };
}

/** The calls and ledger one transcript line records. */
export function claudeEntryUsage(state: ClaudeState, entry: unknown): ClaudeLineUsage {
	if (!entry || typeof entry !== "object") return NOTHING;
	const e = entry as Json;
	if (!state.cwd && typeof e.cwd === "string") state.cwd = e.cwd;
	if (!state.sessionId && typeof e.sessionId === "string") state.sessionId = e.sessionId;
	if (e.type === "cost-state") return { calls: [], ledger: ledgerOf(e) };
	if (e.type !== "assistant") return NOTHING;
	const ms = msOf(e.timestamp);
	const msg = e.message as Json | undefined;
	const model = typeof msg?.model === "string" ? msg.model : "";
	if (!Number.isFinite(ms) || !msg || !model || model === "<synthetic>") return NOTHING;
	const u = msg.usage as Json | undefined;
	const id =
		typeof msg.id === "string" && msg.id
			? msg.id
			: typeof e.requestId === "string" && e.requestId
				? `r:${e.requestId}`
				: `t:${ms}`;
	const error = e.isApiErrorMessage === true || msg.stop_reason === "error";
	const stored = count(e.costUSD);
	const calls: UsageCall[] = [call(id, ms, model, u, state, undefined, error, stored > 0 ? stored : undefined)];
	const iterations: Json[] = Array.isArray(u?.iterations) ? u.iterations : [];
	iterations.forEach((it, i) => {
		if (it?.type === "advisor_message" && typeof it.model === "string" && it.model !== "<synthetic>") {
			calls.push(call(`${id}:advisor:${i}`, ms, it.model, it, state, "advisor", false, undefined));
		}
	});
	return { calls, ledger: undefined };
}

function counted(ledger: ClaudeLedger): number {
	return Object.values(ledger.models).reduce((n, m) => n + m.input + m.output + m.cacheRead + m.cacheWrite, 0);
}

/**
 * Of the ledgers a session's files carry (a resumed or forked copy keeps its own), the one that counted the most:
 * a ledger only grows, so the largest is the latest.
 */
export function largestLedger(ledgers: readonly ClaudeLedger[]): ClaudeLedger | undefined {
	let best: ClaudeLedger | undefined;
	for (const l of ledgers) if (!best || counted(l) > counted(best)) best = l;
	return best;
}

/**
 * What a session's ledger counted beyond its transcript, one call per model, dated `ms` (the ledger line has no
 * time; a host passes the session's last transcript call). `transcript` holds the session's transcript totals by
 * `ledgerModelKey`. A bucket the transcript already exceeds contributes nothing.
 */
export function claudeLedgerResidual(
	ledger: ClaudeLedger,
	transcript: ReadonlyMap<string, LedgerTotals>,
	ms: number,
): UsageCall[] {
	const out: UsageCall[] = [];
	for (const [model, l] of Object.entries(ledger.models)) {
		const t = transcript.get(model);
		const over = (a: number, b: number | undefined) => Math.max(0, a - (b ?? 0));
		const cacheWrite = over(l.cacheWrite, t?.cacheWrite);
		const residual = tokens(
			over(l.input, t?.input),
			over(l.cacheRead, t?.cacheRead),
			cacheWrite,
			Math.min(cacheWrite, over(l.cacheWrite1h, t?.cacheWrite1h)),
			over(l.output, t?.output),
			0,
		);
		const webSearches = over(l.webSearches, t?.webSearches);
		if (residual.input + residual.cacheRead + residual.cacheWrite + residual.output + webSearches === 0) continue;
		out.push({ ...ledgerCall(`ledger:${ledger.sessionId}:${model}`, ms, model), tokens: residual, webSearches });
	}
	return out;
}

/**
 * Claude Code's own `stats-cache.json`: per-model lifetime totals and per-day input+output tokens, for history whose
 * transcripts are gone. Each day before the first transcript gets its share of every model's totals in proportion to
 * that day's tokens: exact in sum, an estimate in its daily split. Each call is one model's day, dated at noon UTC.
 */
export function claudeStatsArchive(path: string, firstTranscriptDay: string | undefined): UsageCall[] {
	let raw: Json;
	try {
		raw = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return [];
	}
	const daily: Json[] = Array.isArray(raw?.dailyModelTokens) ? raw.dailyModelTokens : [];
	const lifetime: Json = raw?.modelUsage && typeof raw.modelUsage === "object" ? raw.modelUsage : {};
	const totals = new Map<string, number>();
	for (const d of daily)
		for (const [m, v] of Object.entries(d?.tokensByModel ?? {})) totals.set(m, (totals.get(m) ?? 0) + count(v));
	const out: UsageCall[] = [];
	for (const d of daily) {
		const date = d?.date;
		if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
		if (firstTranscriptDay && date >= firstTranscriptDay) continue;
		for (const [model, dayTokens] of Object.entries(d.tokensByModel ?? {})) {
			const u = lifetime[model] as Json | undefined;
			const total = totals.get(model) ?? 0;
			if (!u || total <= 0 || count(dayTokens) <= 0) continue;
			const share = count(dayTokens) / total;
			const part = (v: unknown) => Math.round(count(v) * share);
			out.push({
				...ledgerCall(`archive:${date}:${model}`, Date.parse(`${date}T12:00:00Z`), model),
				tokens: tokens(
					part(u.inputTokens),
					part(u.cacheReadInputTokens),
					part(u.cacheCreationInputTokens),
					0,
					part(u.outputTokens),
					0,
				),
				webSearches: part(u.webSearchRequests),
			});
		}
	}
	return out;
}

/** A call no transcript line records: a ledger residual or an archived day. */
function ledgerCall(key: string, ms: number, model: string): UsageCall {
	return {
		key,
		ms,
		provider: "anthropic",
		model,
		tokens: tokens(0, 0, 0, 0, 0, 0),
		kind: "ledger",
		webSearches: 0,
		speed: "standard",
		geo: "global",
		storedUsd: undefined,
		trustStored: false,
		effort: undefined,
		error: false,
		aborted: false,
		durationMs: 0,
		agent: undefined,
	};
}

export function sumTotals(a: LedgerTotals | undefined, b: LedgerTotals): LedgerTotals {
	return {
		input: (a?.input ?? 0) + b.input,
		output: (a?.output ?? 0) + b.output,
		cacheRead: (a?.cacheRead ?? 0) + b.cacheRead,
		cacheWrite: (a?.cacheWrite ?? 0) + b.cacheWrite,
		cacheWrite1h: (a?.cacheWrite1h ?? 0) + b.cacheWrite1h,
		webSearches: (a?.webSearches ?? 0) + b.webSearches,
	};
}

/** Adds a call to a session's per-model transcript totals, the input `claudeLedgerResidual` compares against. */
export function addToTranscript(totals: Map<string, LedgerTotals>, c: UsageCall): void {
	if (c.kind === "ledger") return;
	const key = ledgerModelKey(c.model);
	totals.set(key, sumTotals(totals.get(key), { ...c.tokens, webSearches: c.webSearches }));
}
