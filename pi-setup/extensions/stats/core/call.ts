/**
 * One billed model call, as every reader reports it and every host stores it. Token buckets are the
 * provider's billing buckets: `input` excludes cache reads and writes, `cacheWrite1h` is the part of
 * `cacheWrite` written with a one-hour lifetime, and `reasoning` is the part of `output` that was thinking.
 */
export interface UsageTokens {
	readonly input: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly cacheWrite1h: number;
	readonly output: number;
	readonly reasoning: number;
}

/**
 * `main`: a turn of the session itself. `subagent`: a call a sub-agent made. `compaction`: a summary request.
 * `cache-ping`: a keep-warm read. `nested`: model work a tool did inside a turn. `ledger`: spend an agent's own
 * ledger holds that no transcript line records.
 */
export type CallKind = "main" | "subagent" | "compaction" | "cache-ping" | "nested" | "ledger";

export interface UsageCall {
	/** The call's identity within its harness: the same call read from two files has the same key. */
	readonly key: string;
	readonly ms: number;
	/** As the agent recorded it; the price book maps plan and reseller providers to the model's vendor. */
	readonly provider: string;
	readonly model: string;
	readonly tokens: UsageTokens;
	readonly kind: CallKind;
	readonly webSearches: number;
	readonly speed: Speed;
	readonly geo: "global" | "us";
	/** What the agent itself recorded for the call; used only when `trustStored` says it is the right price. */
	readonly storedUsd: number | undefined;
	readonly trustStored: boolean;
	readonly effort: string | undefined;
	readonly error: boolean;
	readonly aborted: boolean;
	readonly durationMs: number;
	/** The sub-agent that made the call, for `subagent` calls. */
	readonly agent: string | undefined;
}

/** The service tier a request ran at: `fast` is priority processing, `flex` the discounted slow lane. */
export type Speed = "standard" | "fast" | "ultrafast" | "flex";

export const NO_TOKENS: UsageTokens = {
	input: 0,
	cacheRead: 0,
	cacheWrite: 0,
	cacheWrite1h: 0,
	output: 0,
	reasoning: 0,
};

export function totalTokens(t: UsageTokens): number {
	return t.input + t.cacheRead + t.cacheWrite + t.output;
}

/** The prompt a provider sizes a request by: everything it read, cached or not. */
export function promptTokens(t: UsageTokens): number {
	return t.input + t.cacheRead + t.cacheWrite;
}

/** A finite, non-negative count from a value read off disk. */
export function count(value: unknown): number {
	const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : 0;
	return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Milliseconds from an epoch number or an ISO string; NaN when neither. */
export function msOf(value: unknown): number {
	const ms = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isFinite(ms) && ms > 0 ? Math.trunc(ms) : Number.NaN;
}

/** Bounds the subsets so a malformed record cannot claim more cache-1h or reasoning than its parent bucket. */
export function tokens(
	input: number,
	cacheRead: number,
	cacheWrite: number,
	cacheWrite1h: number,
	output: number,
	reasoning: number,
): UsageTokens {
	return {
		input,
		cacheRead,
		cacheWrite,
		cacheWrite1h: Math.min(cacheWrite1h, cacheWrite),
		output,
		reasoning: Math.min(reasoning, output),
	};
}
