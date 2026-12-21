import path from "node:path";
import { AGENT_RESULT_TYPE } from "../../tools/lib/agent-channel";
import type { UsageCall } from "../core/call";
import { initPiState, type PiContext, type PiEntryUsage, type PiRun, piChildAgent, piChildId, piChildIds, piEntryUsage } from "../core/readers/pi";
import { callTurn, priceCall } from "../pricing";
import {
	addAgentRun,
	addAgentSpend,
	addCacheRead,
	addCompaction,
	addPrompt,
	addToolResult,
	addTurn,
	bump,
	cleanText,
	dayKey,
	emptyRecord,
	modelKey,
	msOf,
	num,
	type SessionRecord,
	T,
	T_LEN,
	type ToolCall,
	textOf,
	toolName,
	UNKNOWN_MODEL,
	ZERO_COST,
} from "../record";
import type { FileSpec, LineEnv } from "./files";

/**
 * pi's own sessions, and the harness's sub-agent sessions beside them in `sessions-sub/`. What a call cost and
 * which entries hold calls is the shared reader's (`core/readers/pi.ts`); prompts, tools, goals and names are read
 * here. A sub-agent's own file is an agent record of the session that ran it; a run without one is counted from the
 * copy its parent recorded. The two copies of a reply share a key, so whichever is read first counts it.
 */

const IMPORTED = /^\[(opencode|claude|codex)\] /;
const CHILD = "pi:agent:";
const MAX_DEPTH = 4;

function isAgentDetails(details: any): boolean {
	return !!details && typeof details === "object" && !!details.usage && ("agent" in details || "exitCode" in details);
}

function hash53(text: string): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < text.length; i++) {
		const c = text.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 2654435761);
		h2 = Math.imul(h2 ^ c, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** True the first time any record reads this sub-agent reply. */
function firstSighting(rec: SessionRecord, env: LineEnv, call: UsageCall): boolean {
	const key = `s:${hash53(call.key)}`;
	if (env.seen.has(key)) return false;
	env.seen.set(key, "");
	rec.dedup[key] = "";
	return true;
}

/** The tool calls a sub-agent made, from the copy of its transcript its parent recorded, when it has no file of its own. */
function agentTools(rec: SessionRecord, day: string, messages: unknown, ctx: PiContext, depth = 1): void {
	if (depth > MAX_DEPTH || !Array.isArray(messages)) return;
	for (const cm of messages as any[]) {
		if (cm?.role !== "toolResult" || typeof cm.toolName !== "string") continue;
		const dur = num(cm.durationMs);
		bump(rec.tools, `${day}\tagent\t\t${toolName(cm.toolName)}`, T_LEN, [
			[T.calls, 1],
			[T.errors, cm.isError ? 1 : 0],
			[T.durationMs, dur],
			[T.timed, dur > 0 ? 1 : 0],
			[T.checked, 1],
		]);
		const d = cm.details;
		if (isAgentDetails(d) && !hasOwnFile(d, ctx)) agentTools(rec, day, d.messages, ctx, depth + 1);
	}
}

const hasOwnFile = (run: any, ctx: PiContext) => typeof run?.continueId === "string" && ctx.childExists(run.continueId);

function runsTools(rec: SessionRecord, day: string, runs: unknown, ctx: PiContext): void {
	if (!Array.isArray(runs)) return;
	for (const run of runs) if (isAgentDetails(run) && !hasOwnFile(run, ctx)) agentTools(rec, day, run.messages, ctx);
}

function addRun(rec: SessionRecord, run: PiRun, env: LineEnv): void {
	addAgentRun(rec, dayKey(run.ms), run.agent, run.model, run.failed, run.durationMs);
	const turnsEach = run.calls.length === run.turns ? 1 : run.turns;
	for (const call of run.calls) {
		if (!firstSighting(rec, env, call)) continue;
		const model = run.model || modelKey(call.provider, call.model);
		addAgentSpend(rec, run.agent, model, callTurn(call, priceCall(env.prices, call)), turnsEach);
	}
}

function toolCalls(msg: any): ToolCall[] {
	if (!Array.isArray(msg?.content)) return [];
	return msg.content.filter((c: any) => c?.type === "toolCall" && typeof c.name === "string").map((c: any) => ({ name: c.name, args: c.arguments }));
}

/** A reply of a fork's copied prefix: not counted, but the context it leaves is what the next reply is compared with. */
function prefixTurn(rec: SessionRecord, msg: any, ms: number): void {
	const u = msg.usage ?? {};
	const model = typeof msg.model === "string" ? modelKey(msg.provider ?? rec.state.pi?.provider, msg.model) : (rec.state.model ?? UNKNOWN_MODEL);
	const turn = { ms, model, thinking: "unknown", input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite), cacheWrite1h: num(u.cacheWrite1h), reasoning: 0, cost: ZERO_COST, estimated: false, unpriced: false, durationMs: 0, calls: [] };
	addTurn(rec, turn, false);
}

function addCall(rec: SessionRecord, entry: any, call: UsageCall, env: LineEnv): void {
	if (call.kind === "subagent" && !firstSighting(rec, env, call)) return;
	const priced = priceCall(env.prices, call);
	switch (call.kind) {
		case "main":
		case "subagent":
			return addTurn(rec, callTurn(call, priced, toolCalls(entry.message)));
		case "cache-ping":
			return addCacheRead(rec, callTurn(call, priced));
		case "nested": {
			const tool = typeof entry.message?.toolName === "string" ? entry.message.toolName : "agent";
			return addAgentSpend(rec, tool, undefined, callTurn(call, priced), num(entry.message?.usage?.turns));
		}
		default:
			return addTurn(rec, callTurn(call, priced), true, true);
	}
}

/** The agy-acp bridge (`provider: antigravity`): the agy source reads those conversations in full, so pi skips its copies. */
const BRIDGED_PROVIDER = "antigravity";

function isBridged(call: UsageCall): boolean {
	return call.provider.trim().toLowerCase() === BRIDGED_PROVIDER;
}

function withoutBridgedRun(run: PiRun): PiRun {
	const calls = run.calls.filter((call) => !isBridged(call));
	if (calls.length === run.calls.length) return run;
	const turns = calls.length === 0 ? 0 : run.calls.length === run.turns ? calls.length : run.turns;
	return { ...run, calls, turns };
}

function withoutBridged(usage: PiEntryUsage): PiEntryUsage {
	const calls = usage.calls.filter((call) => !isBridged(call));
	const runs = usage.runs.map(withoutBridgedRun);
	if (calls.length === usage.calls.length && runs.every((run, i) => run === usage.runs[i])) return usage;
	return { calls, runs, children: usage.children };
}

function addUsage(rec: SessionRecord, entry: any, usage: PiEntryUsage, env: LineEnv): void {
	for (const child of usage.children) rec.dedup[`c:${child}`] = "";
	if (usage.runs.length) {
		for (const run of usage.runs) addRun(rec, run, env);
		return;
	}
	for (const call of usage.calls) addCall(rec, entry, call, env);
}

function onHeader(rec: SessionRecord): void {
	const pi = rec.state.pi!;
	rec.state.headerSeen = true;
	rec.id = rec.role === "agent" ? rec.id : (pi.sessionId ?? "");
	rec.cwd = pi.cwd ?? "";
	rec.startMs = pi.startMs ?? 0;
	rec.skipBeforeMs = pi.skipBeforeMs;
}

/** Everything but usage, which `piEntryUsage` already read from the same entry. */
function onEntry(rec: SessionRecord, entry: any, ms: number, counted: boolean, ctx: PiContext): void {
	const st = rec.state;
	switch (entry.type) {
		case "model_change":
			if (entry.provider && entry.modelId) st.model = `${entry.provider}/${entry.modelId}`;
			return;
		case "session_info":
			if (typeof entry.name === "string" && entry.name.trim()) {
				rec.name = cleanText(entry.name);
				const from = IMPORTED.exec(entry.name.trim())?.[1];
				if (from) rec.importOf = from as SessionRecord["importOf"];
			}
			return;
		case "compaction":
			if (counted) addCompaction(rec, ms, num(entry.tokensBefore));
			else st.afterCompaction = true;
			return;
		case "custom": {
			const goal = entry.customType === "pi-codex-goal" ? entry.data?.goal : undefined;
			if (counted && goal?.goalId) rec.goals[goal.goalId] = [String(goal.status ?? "active"), num(goal.usage?.activeSeconds), ms];
			return;
		}
		case "custom_message":
			if (counted && entry.customType === AGENT_RESULT_TYPE) runsTools(rec, dayKey(ms), entry.details?.runs, ctx);
			return;
		case "message":
			return onMessage(rec, entry.message, ms, counted, ctx);
	}
}

function onMessage(rec: SessionRecord, msg: any, ms: number, counted: boolean, ctx: PiContext): void {
	if (!msg || typeof msg !== "object") return;
	if (msg.role === "assistant" && !counted) return prefixTurn(rec, msg, ms);
	if (!counted) return;
	if (msg.role === "user") return addPrompt(rec, ms, textOf(msg.content));
	if (msg.role !== "toolResult") return;
	const tool = typeof msg.toolName === "string" ? msg.toolName : "unknown";
	addToolResult(rec, ms, tool, { error: !!msg.isError, durationMs: num(msg.durationMs) });
	const d = msg.details;
	if (isAgentDetails(d)) {
		if (!hasOwnFile(d, ctx)) agentTools(rec, dayKey(ms), d.messages, ctx);
	} else runsTools(rec, dayKey(ms), d?.runs, ctx);
}

/** Feed one JSONL line. */
export function piLine(rec: SessionRecord, line: string, env: LineEnv, children: ReadonlySet<string>): void {
	let entry: any;
	try {
		entry = JSON.parse(line);
	} catch {
		return;
	}
	if (!entry || typeof entry !== "object") return;
	const st = rec.state;
	st.pi ??= initPiState();
	const ctx: PiContext = { parentExists: env.parentExists, childExists: (id) => children.has(id) };
	const usage = piEntryUsage(st.pi, entry, ctx);
	if (entry.type === "session") {
		if (!st.headerSeen) onHeader(rec);
		return;
	}
	const ms = msOf(entry.timestamp);
	if (!Number.isFinite(ms)) return;
	addUsage(rec, entry, withoutBridged(usage), env);
	const counted = st.pi.skipBeforeMs === undefined || ms >= st.pi.skipBeforeMs;
	onEntry(rec, entry, ms, counted, ctx);
}

/** A sub-agent's record belongs to the session that ran it, however deep: each parent recorded its children's ids. */
export function linkPiChildren(records: SessionRecord[]): void {
	const parentOf = new Map<string, string>();
	const agents = new Set<string>();
	for (const r of records) {
		if (r.harness !== "pi") continue;
		const self = r.role === "agent" ? r.key.slice(CHILD.length) : r.id;
		if (r.role === "agent") agents.add(self);
		for (const k in r.dedup) if (k.startsWith("c:")) parentOf.set(k.slice(2), self);
	}
	for (const r of records) {
		if (r.harness !== "pi" || r.role !== "agent") continue;
		let id = r.key.slice(CHILD.length);
		for (let depth = 0; depth <= MAX_DEPTH; depth++) {
			const parent = parentOf.get(id);
			if (parent === undefined) break;
			id = parent;
			if (!agents.has(id)) break;
		}
		r.id = id;
	}
}

/** `subDir` holds the harness's sub-agent sessions, one flat directory beside pi's own. */
export function piSpec(sessionsDir: string, subDir = path.join(path.dirname(sessionsDir), "sessions-sub")): FileSpec {
	const children = piChildIds(subDir);
	return {
		harness: "pi",
		roots: [sessionsDir, subDir],
		accept: (f) => f.endsWith(".jsonl"),
		create: (f) => {
			const childId = path.dirname(f) === subDir ? piChildId(path.basename(f)) : undefined;
			const rec = emptyRecord("pi", f, childId ? "agent" : "session");
			rec.state.pi = initPiState(childId);
			if (childId) {
				rec.id = childId;
				rec.agentName = piChildAgent(childId);
				rec.state.runCounted = true;
				rec.state.runFailed = true;
			}
			return rec;
		},
		line: (rec, line, env) => piLine(rec, line.toString("utf8"), env, children),
		finish: (rec) => {
			if (rec.role === "agent") rec.key = `${CHILD}${piChildId(path.basename(rec.source))}`;
			else rec.key = rec.id ? `pi:${rec.id}` : `pi:${path.basename(rec.source)}`;
		},
	};
}
