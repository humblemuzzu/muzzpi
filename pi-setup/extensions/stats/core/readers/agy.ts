import { type CallKind, count, msOf, tokens, type UsageCall, type UsageTokens } from "../call";
import { vendorOfModel } from "../normalize";
import { all, decode, duration, message, num, type ProtoFields, stringMap, text, timestamp } from "./protobuf";

/**
 * Antigravity CLI conversations (`~/.gemini/antigravity{-cli,}/conversations/<id>.db`). Every model call is stored
 * twice, on its step (`steps.metadata` #9, retries in #28) and on its generation (`gen_metadata` chat model #4,
 * retries in #17), as `ModelUsageStats`: #2 uncached input, #5 cache reads, #4 cache writes, #3 output (thinking #9
 * included), #11 the provider's response id. Only steps carry a time; only generations carry the model's name.
 * Field numbers are those of agy 1.5.25's embedded descriptors.
 */

export interface AgyRows {
	readonly steps: ReadonlyArray<{ readonly idx: number; readonly type: number; readonly metadata: Uint8Array | null }>;
	readonly gens: ReadonlyArray<{ readonly idx: number; readonly data: Uint8Array | null }>;
	readonly trajectory: Uint8Array | null;
}

export interface AgyConversation {
	readonly calls: UsageCall[];
	readonly cwd: string;
	readonly subagent: boolean;
	/** The conversation that started this one, for a sub-agent's conversation. */
	readonly parentId: string;
}

const CHECKPOINT_STEP = 23;
const API_PROVIDERS: Readonly<Record<number, string>> = { 24: "google", 26: "anthropic", 31: "openai" };

interface GenInfo {
	readonly responseModel: string;
	readonly display: string;
	readonly durationMs: number;
	readonly error: boolean;
	readonly agent: string;
}

interface Found {
	readonly usage: ProtoFields;
	readonly ms: number | undefined;
	readonly kind: "step" | "gen";
	readonly idx: number;
	readonly pos: number;
	readonly checkpoint: boolean;
	readonly gen: GenInfo | undefined;
}

function usagesOf(primary: ProtoFields, retries: Uint8Array[]): ProtoFields[] {
	return [primary, ...retries.map((r) => message(decode(r), 2))];
}

function responseId(u: ProtoFields): string {
	return text(u, 11) || text(u, 12) || text(u, 7);
}

/** "Gemini 4 Neon (High)" → "high". */
function effortOf(display: string): string | undefined {
	return /\(([^)]+)\)\s*$/.exec(display)?.[1]?.trim().toLowerCase() || undefined;
}

/** A display name as an id, for a call whose generation recorded no `response_model`. */
function idOfDisplay(display: string): string {
	return display
		.trim()
		.toLowerCase()
		.replace(/\s*\([^)]*\)\s*$/, "")
		.replace(/\s+/g, "-");
}

function fileUriPath(uri: string): string {
	if (!uri.startsWith("file://")) return uri;
	try {
		return decodeURIComponent(uri.slice("file://".length));
	} catch {
		return uri.slice("file://".length);
	}
}

interface Trajectory {
	readonly ms: number | undefined;
	readonly subagent: boolean;
	readonly parentId: string;
	readonly cwd: string;
}

function trajectoryOf(blob: Uint8Array | null): Trajectory {
	const t = decode(blob ?? undefined);
	const uris = all(t, 7).map((b) => new TextDecoder().decode(b));
	return {
		ms: timestamp(message(t, 2)),
		subagent: num(t, 17) > 0,
		parentId: text(t, 5),
		cwd: uris[0] ? fileUriPath(uris[0]) : "",
	};
}

/** What the generations say: each usage they hold, the generation of each response id, and model enum names. */
function collectGens(rows: AgyRows): {
	found: Found[];
	byResponse: Map<string, GenInfo>;
	learned: Map<number, string>;
} {
	const learned = new Map<number, string>();
	const byResponse = new Map<string, GenInfo>();
	const found: Found[] = [];
	for (const g of rows.gens) {
		const outer = decode(g.data ?? undefined);
		const cm = message(outer, 1);
		const info: GenInfo = {
			responseModel: text(cm, 19),
			display: text(cm, 21),
			durationMs: duration(message(cm, 11)) + duration(message(cm, 12)),
			error: text(outer, 5) !== "",
			agent: stringMap(cm, 20).get("subagent_type") || "subagent",
		};
		if (info.responseModel && num(cm, 3) > 0) learned.set(num(cm, 3), info.responseModel);
		usagesOf(message(cm, 4), all(cm, 17)).forEach((usage, pos) => {
			const id = responseId(usage);
			if (id && !byResponse.has(id)) byResponse.set(id, info);
			found.push({ usage, ms: undefined, kind: "gen", idx: g.idx, pos, checkpoint: false, gen: info });
		});
	}
	return { found, byResponse, learned };
}

function collectSteps(rows: AgyRows): Found[] {
	const out: Found[] = [];
	for (const s of rows.steps) {
		const meta = decode(s.metadata ?? undefined);
		if (!meta.has(9) && !meta.has(28)) continue;
		const ms = timestamp(message(meta, 8)) ?? timestamp(message(meta, 1));
		const checkpoint = s.type === CHECKPOINT_STEP;
		usagesOf(message(meta, 9), all(meta, 28)).forEach((usage, pos) => {
			out.push({ usage, ms, kind: "step", idx: s.idx, pos, checkpoint, gen: undefined });
		});
	}
	return out;
}

interface CallContext {
	readonly trajectory: Trajectory;
	readonly fallbackMs: number;
	readonly byResponse: ReadonlyMap<string, GenInfo>;
	readonly learned: ReadonlyMap<number, string>;
}

function toCall(id: string, f: Found, c: CallContext): UsageCall | undefined {
	const u = f.usage;
	const thinking = num(u, 9);
	const t = tokens(num(u, 2), num(u, 5), num(u, 4), 0, Math.max(num(u, 3), thinking + num(u, 10)), thinking);
	if (t.input + t.cacheRead + t.cacheWrite + t.output === 0) return undefined;
	const gen = f.gen ?? c.byResponse.get(id);
	const model =
		gen?.responseModel ||
		c.learned.get(num(u, 1)) ||
		(gen?.display ? idOfDisplay(gen.display) : "") ||
		`agy-model-${num(u, 1)}`;
	const subagent = c.trajectory.subagent;
	const kind: CallKind = f.checkpoint ? "compaction" : subagent ? "subagent" : "main";
	return {
		key: id,
		ms: f.ms ?? c.trajectory.ms ?? c.fallbackMs,
		provider: API_PROVIDERS[num(u, 6)] ?? vendorOfModel(model) ?? "google",
		model,
		tokens: t,
		kind,
		webSearches: 0,
		speed: "standard",
		geo: "global",
		storedUsd: undefined,
		trustStored: false,
		effort: gen?.display ? effortOf(gen.display) : undefined,
		error: gen?.error ?? false,
		aborted: false,
		durationMs: gen?.durationMs ?? 0,
		agent: subagent ? (gen?.agent ?? "subagent") : undefined,
	};
}

/** The calls of one conversation database, each once, by response id. `fallbackMs` dates a call no step dates. */
export function agyConversation(conversationId: string, rows: AgyRows, fallbackMs: number): AgyConversation {
	const trajectory = trajectoryOf(rows.trajectory);
	const { found, byResponse, learned } = collectGens(rows);
	const context: CallContext = { trajectory, fallbackMs, byResponse, learned };
	const seen = new Set<string>();
	const calls: UsageCall[] = [];
	for (const f of [...collectSteps(rows), ...found]) {
		const id = responseId(f.usage) || `${conversationId}:${f.kind}:${f.idx}:${f.pos}`;
		if (seen.has(id)) continue;
		const call = toCall(id, f, context);
		if (!call) continue;
		seen.add(id);
		calls.push(call);
	}
	return { calls, cwd: trajectory.cwd, subagent: trajectory.subagent, parentId: trajectory.parentId };
}

/**
 * Calls a conversation's `brain/<id>/.system_generated/logs/transcript.jsonl` records that its database does not:
 * a rolled-back range, or a conversation whose database was deleted. Records are matched to the calls already known
 * from the database by their (input, cache read, output) counts; each known call absorbs one matching record.
 */
export function agyTranscriptCalls(
	conversationId: string,
	lines: readonly string[],
	known: ReadonlyArray<Pick<UsageTokens, "input" | "cacheRead" | "output">>,
	subagent: boolean,
): UsageCall[] {
	const unmatched = new Map<string, number>();
	for (const t of known) {
		const k = `${t.input}:${t.cacheRead}:${t.output}`;
		unmatched.set(k, (unmatched.get(k) ?? 0) + 1);
	}
	const out: UsageCall[] = [];
	for (const line of lines) {
		const call = transcriptCall(conversationId, line, subagent);
		if (!call) continue;
		const k = `${call.tokens.input}:${call.tokens.cacheRead}:${call.tokens.output}`;
		const left = unmatched.get(k) ?? 0;
		if (left > 0) unmatched.set(k, left - 1);
		else out.push(call);
	}
	return out;
}

/** A transcript line's call; its key holds the step, time and counts, since step numbers repeat after a rewind. */
function transcriptCall(conversationId: string, line: string, subagent: boolean): UsageCall | undefined {
	let r: Record<string, any>;
	try {
		r = JSON.parse(line);
	} catch {
		return undefined;
	}
	const input = count(r?.input_tokens);
	const cacheRead = count(r?.cache_read_tokens);
	const output = count(r?.output_tokens);
	const ms = msOf(r?.created_at);
	if (input + cacheRead + output === 0 || !Number.isFinite(ms)) return undefined;
	const model = typeof r.model === "string" && r.model ? r.model : "agy-model-unknown";
	return {
		key: `transcript:${conversationId}:${count(r.step_index)}:${ms}:${input}:${cacheRead}:${output}`,
		ms,
		provider: vendorOfModel(model) ?? "google",
		model,
		tokens: tokens(input, cacheRead, 0, 0, output, 0),
		kind: r.type === "CHECKPOINT" ? "compaction" : subagent ? "subagent" : "main",
		webSearches: 0,
		speed: "standard",
		geo: "global",
		storedUsd: undefined,
		trustStored: false,
		effort: undefined,
		error: false,
		aborted: false,
		durationMs: 0,
		agent: subagent ? "subagent" : undefined,
	};
}
