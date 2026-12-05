import { count, tokens, type UsageCall } from "../call";

/**
 * OpenCode (`$XDG_DATA_HOME/opencode/opencode*.db`): one assistant row per model call, in `session_message` (2.x)
 * or `message` (1.x). A row is rewritten while its call streams, and a fork copies its parent's rows under new
 * ids with the same `time.created`, model and counts, so a call is keyed by its start instant and model, never by
 * row id or completion time (migrated rows all carry the migration's instant as `time.completed`).
 *
 * The stored counts changed meaning twice: reasoning was part of `output` until 2026-04-06T03:44:46Z (v1.3.16)
 * and apart from it after; and `input` included cache reads for non-Anthropic providers before v1.0.62 and for
 * Anthropic/Bedrock in v1.3.4–1.3.5. Session counters in `session_v2` also hold calls with no row (titles,
 * compaction summaries the v1 migration dropped, reverted steps): what they hold beyond the rows is the residual.
 */

export interface OpencodeRow {
	readonly sessionId: string;
	readonly created: number;
	readonly provider: string;
	readonly model: string;
	readonly variant: string;
	readonly input: number;
	readonly output: number;
	readonly reasoning: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly cost: number;
	readonly errorName: string;
}

export interface OpencodeCounters {
	readonly input: number;
	readonly output: number;
	readonly reasoning: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
}

const REASONING_APART_FROM = Date.parse("2026-04-06T03:44:46Z");
const INPUT_EXCLUSIVE_FROM = Date.parse("2025-11-12T00:00:00Z");
const ANTHROPIC_INCLUSIVE = [Date.parse("2026-03-27T00:00:00Z"), Date.parse("2026-03-29T18:02:00Z")] as const;

/** Models that report reasoning beside output in any era (`reasoning > output` happens only then). */
export function reasoningApartModels(rows: Iterable<OpencodeRow>): Set<string> {
	const out = new Set<string>();
	for (const r of rows) if (r.reasoning > r.output) out.add(`${r.provider}/${r.model}`);
	return out;
}

function reasoningApart(provider: string, model: string, ms: number, apart: ReadonlySet<string>): boolean {
	return ms >= REASONING_APART_FROM || apart.has(`${provider}/${model}`);
}

/** `input` minus the cache it wrongly held, in the eras when it held it; a row whose input is smaller cannot have. */
function uncachedInput(provider: string, ms: number, input: number, cacheRead: number, cacheWrite: number): number {
	const anthropic = provider === "anthropic" || provider === "amazon-bedrock" || provider === "bedrock";
	const inclusive = anthropic ? ms >= ANTHROPIC_INCLUSIVE[0] && ms < ANTHROPIC_INCLUSIVE[1] : ms < INPUT_EXCLUSIVE_FROM;
	return inclusive && input >= cacheRead + cacheWrite ? input - cacheRead - cacheWrite : input;
}

export function opencodeKey(row: Pick<OpencodeRow, "created" | "provider" | "model">): string {
	return `${row.created}|${row.provider}|${row.model}`;
}

/** The call one assistant row records; `agent` names the sub-agent when the row's session is a child session. */
export function opencodeCall(
	row: OpencodeRow,
	apart: ReadonlySet<string>,
	agent: string | undefined,
): UsageCall | undefined {
	const output = reasoningApart(row.provider, row.model, row.created, apart) ? row.output + row.reasoning : row.output;
	const input = uncachedInput(row.provider, row.created, row.input, row.cacheRead, row.cacheWrite);
	const t = tokens(input, row.cacheRead, row.cacheWrite, 0, output, row.reasoning);
	if (t.input + t.cacheRead + t.cacheWrite + t.output === 0 && !row.errorName) return undefined;
	return {
		key: opencodeKey(row),
		ms: row.created,
		provider: row.provider,
		model: row.model,
		tokens: t,
		kind: agent ? "subagent" : "main",
		webSearches: 0,
		speed: "standard",
		geo: "global",
		storedUsd: row.cost > 0 ? row.cost : undefined,
		trustStored: false,
		effort: row.variant && row.variant !== "default" ? row.variant : undefined,
		error: !!row.errorName && row.errorName !== "MessageAbortedError",
		aborted: row.errorName === "MessageAbortedError",
		durationMs: 0,
		agent,
	};
}

/**
 * A session's counters beyond the sum of its rows, as one call: OpenCode's titles, compaction summaries and
 * reverted steps, priced at `model` and dated `ms` (the host passes the session's first compaction, else its
 * first call). The counters sum raw rows, so the residual takes the era rules of its date.
 */
export function opencodeResidual(
	sessionId: string,
	counters: OpencodeCounters,
	rows: readonly OpencodeRow[],
	provider: string,
	model: string,
	ms: number,
	apart: ReadonlySet<string>,
	agent: string | undefined,
): UsageCall | undefined {
	const sum = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
	for (const r of rows) {
		sum.input += r.input;
		sum.output += r.output;
		sum.reasoning += r.reasoning;
		sum.cacheRead += r.cacheRead;
		sum.cacheWrite += r.cacheWrite;
	}
	const over = (a: number, b: number) => Math.max(0, count(a) - b);
	const reasoning = over(counters.reasoning, sum.reasoning);
	const rawOutput = over(counters.output, sum.output);
	const output = reasoningApart(provider, model, ms, apart) ? rawOutput + reasoning : rawOutput;
	const t = tokens(
		over(counters.input, sum.input),
		over(counters.cacheRead, sum.cacheRead),
		over(counters.cacheWrite, sum.cacheWrite),
		0,
		output,
		reasoning,
	);
	if (t.input + t.cacheRead + t.cacheWrite + t.output === 0) return undefined;
	return {
		key: `residual:${sessionId}`,
		ms,
		provider,
		model,
		tokens: t,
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
		agent,
	};
}
