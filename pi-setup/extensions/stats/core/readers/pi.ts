import { existsSync, readdirSync } from "node:fs";
import { type CallKind, count, msOf, promptTokens, tokens, type UsageCall, type UsageTokens } from "../call";

/**
 * pi sessions (`<agent dir>/sessions/**.jsonl`) and the harness's sub-agent sessions (`sessions-sub/<ts>_<agent>-<uuid>.jsonl`).
 * Usage lives in assistant messages, `usage` / `compaction` / `branch_summary` entries, tool results that did model
 * work, the harness's `cache-ping` entries, and sub-agent runs the parent records. A sub-agent with its own session
 * file is counted from that file; the parent's copy counts only for runs that have no file.
 */

const IMPORTED = /^\[(opencode|claude|codex)\] /;
const MAX_RUN_DEPTH = 5;

/** What a session file's earlier lines say about the ones after; JSON-serializable so a read can resume. */
export interface PiState {
	headerSeen?: boolean;
	sessionId?: string;
	cwd?: string;
	startMs?: number;
	provider?: string;
	model?: string;
	thinking?: string;
	/** Entries stamped before this instant are a fork's copy of its parent, counted in the parent. */
	skipBeforeMs?: number;
	/** The harness this session was imported from; its turns are that harness's, not pi's. */
	importOf?: string;
	/** Set for a sub-agent's own session file: the agent's name. */
	child?: string;
}

export interface PiContext {
	parentExists(path: string): boolean;
	/** Whether the sub-agent run with this `continueId` has its own session file. */
	childExists(continueId: string): boolean;
}

/** A sub-agent run as its parent recorded it; its spend is in `calls` unless the run has its own file. */
export interface PiRun {
	readonly ms: number;
	readonly agent: string;
	readonly model: string;
	readonly failed: boolean;
	readonly durationMs: number;
	readonly continueId: string | undefined;
	readonly calls: readonly UsageCall[];
	/** The model replies in `calls`, or the run's recorded count when only its totals survive; 0 with a file of its own. */
	readonly turns: number;
}

export interface PiEntryUsage {
	readonly calls: readonly UsageCall[];
	readonly runs: readonly PiRun[];
	/** `continueId`s of runs this entry recorded: the parent of each child session. */
	readonly children: readonly string[];
}

const NOTHING: PiEntryUsage = { calls: [], runs: [], children: [] };

type Json = Record<string, any>;

/** A child file is `<timestamp>_<agent>-<uuid>.jsonl`; its id is the `continueId` its parent holds. */
export function piChildId(fileName: string): string | undefined {
	const m = /^[^_]+_(.+)\.jsonl$/.exec(fileName);
	return m?.[1];
}

/** The ids of the sub-agent sessions under `dir`: a run whose id is here is counted from its own file. */
export function piChildIds(dir: string): Set<string> {
	const ids = new Set<string>();
	if (!existsSync(dir)) return ids;
	for (const name of readdirSync(dir)) {
		const id = piChildId(name);
		if (id) ids.add(id);
	}
	return ids;
}

export function piChildAgent(childId: string): string {
	return childId.split("-")[0] || "agent";
}

export function initPiState(childId?: string): PiState {
	return childId ? { child: piChildAgent(childId) } : {};
}

/**
 * pi's stored cost is its own price at the time of use, harness re-pricing included, so it stands, except where
 * pi is known to have priced wrong: xAI requests whose prompt reached 200k tokens were billed at the short-context
 * rate until pi learned xAI's tiers, and Sonnet 5.5 cache reads kept the old $0.20 for a while after the cut.
 */
function trustStored(provider: string, model: string, ms: number, t: UsageTokens): boolean {
	if (/^grok-4\.[5-9]/.test(model) && promptTokens(t) >= 200_000) return false;
	if (provider === "anthropic" && model === "claude-sonnet-5-5" && ms >= Date.parse("2026-10-07T00:00:00Z"))
		return false;
	return true;
}

function usageTokens(u: Json): UsageTokens {
	return tokens(
		count(u.input),
		count(u.cacheRead),
		count(u.cacheWrite),
		count(u.cacheWrite1h),
		count(u.output),
		count(u.reasoning),
	);
}

function storedCost(u: Json): number | undefined {
	const c = u.cost;
	const total = typeof c === "object" && c ? count(c.total) : count(c);
	return total > 0 ? total : undefined;
}

function splitModel(qualified: unknown): { provider: string; model: string } {
	if (typeof qualified !== "string" || !qualified) return { provider: "", model: "" };
	const slash = qualified.indexOf("/");
	return slash === -1
		? { provider: "", model: qualified }
		: { provider: qualified.slice(0, slash), model: qualified.slice(slash + 1) };
}

interface CallInput {
	readonly prefix: string;
	readonly ms: number;
	readonly provider: string;
	readonly model: string;
	readonly usage: Json;
	readonly kind: CallKind;
	readonly agent: string | undefined;
	readonly effort?: string;
	readonly stopReason?: unknown;
	readonly durationMs?: unknown;
}

/**
 * The identity a call keeps in every file that holds it: a fork's copy and a parent's embed of a child's reply
 * carry the same timestamp, model, counts and cost as the original.
 */
function makeCall(c: CallInput): UsageCall | undefined {
	const t = usageTokens(c.usage);
	const stored = storedCost(c.usage);
	const failed = c.stopReason === "error" || c.stopReason === "aborted";
	if (t.input + t.cacheRead + t.cacheWrite + t.output === 0 && stored === undefined && !failed) return undefined;
	return {
		key: [c.prefix, c.ms, c.provider, c.model, t.input, t.output, t.cacheRead, t.cacheWrite, stored ?? 0].join("|"),
		ms: c.ms,
		provider: c.provider,
		model: c.model,
		tokens: t,
		kind: c.kind,
		webSearches: 0,
		speed: "standard",
		geo: "global",
		storedUsd: stored,
		trustStored: trustStored(c.provider, c.model, c.ms, t),
		effort: c.effort,
		error: c.stopReason === "error",
		aborted: c.stopReason === "aborted",
		durationMs: count(c.durationMs),
		agent: c.agent,
	};
}

function assistantCall(
	msg: Json,
	fallbackMs: number,
	state: PiState,
	kind: CallKind,
	agent: string | undefined,
): UsageCall | undefined {
	if (!msg.usage || typeof msg.usage !== "object") return undefined;
	const ms = msOf(msg.timestamp);
	return makeCall({
		prefix: "A",
		ms: Number.isFinite(ms) ? ms : fallbackMs,
		provider: typeof msg.provider === "string" ? msg.provider : (state.provider ?? ""),
		model: typeof msg.model === "string" ? msg.model : (state.model ?? ""),
		usage: msg.usage,
		kind,
		agent,
		effort: typeof msg.thinkingLevel === "string" ? msg.thinkingLevel : state.thinking,
		stopReason: msg.stopReason,
		durationMs: msg.durationMs,
	});
}

/** A sub-agent run as the harness records it: totals in `usage`, and its agent's name or the child's exit code. */
function isRunDetails(d: unknown): boolean {
	return !!d && typeof d === "object" && !!(d as Json).usage && ("agent" in (d as Json) || "exitCode" in (d as Json));
}

function runFailed(run: Json, isError: boolean): boolean {
	if (typeof run.status === "string") return run.status !== "done";
	return (
		isError ||
		(typeof run.exitCode === "number" && run.exitCode !== 0) ||
		run.stopReason === "error" ||
		run.stopReason === "aborted"
	);
}

/** A run's own spend when it has no file of its own: its embedded replies one by one, else its recorded totals. */
function embeddedCalls(
	run: Json,
	messages: readonly Json[],
	agent: string,
	ms: number,
	state: PiState,
): { calls: UsageCall[]; turns: number } {
	const calls: UsageCall[] = [];
	for (const m of messages) {
		if (m?.role === "assistant") {
			const call = assistantCall(m, ms, state, "subagent", agent);
			if (call) calls.push(call);
		}
	}
	if (calls.length > 0) return { calls, turns: calls.length };
	const { provider, model } = splitModel(run.model);
	const prefix = `R:${typeof run.continueId === "string" ? run.continueId : ""}`;
	const call = makeCall({ prefix, ms, provider, model, usage: run.usage, kind: "subagent", agent });
	return { calls: call ? [call] : [], turns: call ? Math.max(1, count(run.usage?.turns)) : 0 };
}

/**
 * The run and, when it has no file of its own, the runs its embedded tool results recorded: each run's totals
 * cover its own replies only, so a nested run is a run of its own, never part of its parent's.
 */
function toRuns(
	run: Json,
	name: string,
	ms: number,
	isError: boolean,
	state: PiState,
	ctx: PiContext,
	depth: number,
): PiRun[] {
	const agent = typeof run.agent === "string" && run.agent ? run.agent : name;
	const continueId = typeof run.continueId === "string" && run.continueId ? run.continueId : undefined;
	const ownFile = continueId !== undefined && ctx.childExists(continueId);
	const messages: Json[] = Array.isArray(run.messages) ? run.messages : [];
	const spend = ownFile ? { calls: [], turns: 0 } : embeddedCalls(run, messages, agent, ms, state);
	const self: PiRun = {
		ms,
		agent,
		model: typeof run.model === "string" ? run.model : "",
		failed: runFailed(run, isError),
		durationMs: count(run.durationMs),
		continueId,
		...spend,
	};
	if (ownFile || depth >= MAX_RUN_DEPTH) return [self];
	const nested = messages.flatMap((m) =>
		m?.role === "toolResult" && isRunDetails(m.details)
			? toRuns(m.details, typeof m.toolName === "string" ? m.toolName : "agent", ms, !!m.isError, state, ctx, depth + 1)
			: [],
	);
	return [self, ...nested];
}

function runsUsage(runs: readonly PiRun[]): PiEntryUsage {
	return {
		calls: runs.flatMap((r) => r.calls),
		runs,
		children: runs.flatMap((r) => (r.continueId ? [r.continueId] : [])),
	};
}

function onHeader(state: PiState, entry: Json, ctx: PiContext): void {
	if (state.headerSeen) return;
	state.headerSeen = true;
	if (typeof entry.id === "string") state.sessionId = entry.id;
	if (typeof entry.cwd === "string") state.cwd = entry.cwd;
	const start = msOf(entry.timestamp);
	if (Number.isFinite(start)) state.startMs = start;
	if (typeof entry.parentSession === "string" && Number.isFinite(start) && ctx.parentExists(entry.parentSession)) {
		state.skipBeforeMs = start;
	}
}

/** Entries that only change what later entries read; true when `e` was one. */
function onStateEntry(state: PiState, e: Json): boolean {
	switch (e.type) {
		case "model_change":
			if (typeof e.provider === "string" && typeof e.modelId === "string") {
				state.provider = e.provider;
				state.model = e.modelId;
			}
			return true;
		case "thinking_level_change":
			if (typeof e.thinkingLevel === "string") state.thinking = e.thinkingLevel;
			return true;
		case "session_info": {
			const from = typeof e.name === "string" ? IMPORTED.exec(e.name.trim())?.[1] : undefined;
			if (from) state.importOf = from;
			return true;
		}
	}
	return false;
}

function single(call: UsageCall | undefined): PiEntryUsage {
	return call ? { calls: [call], runs: [], children: [] } : NOTHING;
}

/** A tool result: a sub-agent run (blocking, or the runs a wait returned), or model work the tool did itself. */
function toolResultUsage(
	state: PiState,
	msg: Json,
	ms: number,
	ctx: PiContext,
	agent: string | undefined,
): PiEntryUsage {
	const name = typeof msg.toolName === "string" ? msg.toolName : "agent";
	const d = msg.details as Json | undefined;
	if (d && isRunDetails(d)) return runsUsage(toRuns(d, name, ms, !!msg.isError, state, ctx, 1));
	if (Array.isArray(d?.runs))
		return runsUsage(d.runs.filter(isRunDetails).flatMap((r: Json) => toRuns(r, name, ms, false, state, ctx, 1)));
	if (!msg.usage || typeof msg.usage !== "object") return NOTHING;
	return single(
		makeCall({ prefix: `T:${name}`, ms, provider: "", model: "", usage: msg.usage, kind: "nested", agent }),
	);
}

/** A call an entry of its own records: a cache ping, a usage entry, a compaction or a branch summary. */
function entryCall(
	state: PiState,
	e: Json,
	ms: number,
	kind: CallKind,
	agent: string | undefined,
): UsageCall | undefined {
	const from = (x: Json) => ({
		provider: typeof x.provider === "string" ? x.provider : (state.provider ?? ""),
		model: typeof x.model === "string" ? x.model : (state.model ?? ""),
	});
	switch (e.type) {
		case "custom":
			if (e.customType !== "cache-ping" || !e.data?.usage) return undefined;
			return makeCall({ prefix: "P", ms, ...from(e.data), usage: e.data.usage, kind: "cache-ping", agent });
		case "usage": {
			const prefix = `U:${typeof e.kind === "string" ? e.kind : ""}`;
			return makeCall({
				prefix,
				ms,
				...from(e),
				usage: e.usage ?? {},
				kind: e.kind === "cache_warm" ? "cache-ping" : kind,
				agent,
			});
		}
		case "compaction":
		case "branch_summary":
			if (!e.usage || typeof e.usage !== "object") return undefined;
			return makeCall({
				prefix: e.type === "compaction" ? "C" : "B",
				ms,
				...from(e),
				usage: e.usage,
				kind: "compaction",
				agent,
			});
	}
	return undefined;
}

/**
 * The usage one session entry records, and the state the entries after it read. Entries of a fork's copied
 * prefix and of an imported session update the state but count nothing.
 */
export function piEntryUsage(state: PiState, entry: unknown, ctx: PiContext): PiEntryUsage {
	if (!entry || typeof entry !== "object") return NOTHING;
	const e = entry as Json;
	if (e.type === "session") {
		onHeader(state, e, ctx);
		return NOTHING;
	}
	const ms = msOf(e.timestamp);
	if (!Number.isFinite(ms) || onStateEntry(state, e)) return NOTHING;
	if (state.importOf || (state.skipBeforeMs !== undefined && ms < state.skipBeforeMs)) return NOTHING;
	const kind: CallKind = state.child ? "subagent" : "main";
	const agent = state.child;
	if (e.type === "message") {
		const msg = e.message as Json | undefined;
		if (msg?.role === "assistant") return single(assistantCall(msg, ms, state, kind, agent));
		return msg?.role === "toolResult" ? toolResultUsage(state, msg, ms, ctx, agent) : NOTHING;
	}
	if (e.type === "custom_message") {
		if (e.customType !== "agent-result" || !Array.isArray(e.details?.runs)) return NOTHING;
		return runsUsage(
			e.details.runs.filter(isRunDetails).flatMap((r: Json) => toRuns(r, "agent", ms, false, state, ctx, 1)),
		);
	}
	return single(entryCall(state, e, ms, kind, agent));
}
