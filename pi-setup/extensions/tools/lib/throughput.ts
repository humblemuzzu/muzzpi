/**
 * Output speed as Artificial Analysis publishes it: generated tokens
 * (reasoning included in `usage.output`) over pi's monotonic `durationMs`.
 */

export interface ThroughputSample {
	outputTokens: number;
	durationMs: number;
}

export interface ThroughputMessage {
	role?: unknown;
	stopReason?: unknown;
	usage?: { output?: unknown } | null;
	durationMs?: unknown;
}

const MIN_DURATION_MS = 100;

export function throughputSample(message: ThroughputMessage | null | undefined): ThroughputSample | undefined {
	if (!message || message.role !== "assistant") return undefined;
	if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
	const outputTokens = Number(message.usage?.output ?? 0);
	const durationMs = Number(message.durationMs);
	if (!Number.isFinite(outputTokens) || outputTokens < 1) return undefined;
	if (!Number.isFinite(durationMs) || durationMs < MIN_DURATION_MS) return undefined;
	return { outputTokens, durationMs };
}

/** Token-weighted over the run: a short tool call can't move the figure far. */
export function aggregateTps(samples: readonly ThroughputSample[]): number | undefined {
	let outputTokens = 0;
	let durationMs = 0;
	for (const sample of samples) {
		outputTokens += sample.outputTokens;
		durationMs += sample.durationMs;
	}
	if (outputTokens < 1 || durationMs < MIN_DURATION_MS) return undefined;
	return outputTokens / (durationMs / 1000);
}

export function formatTps(tps: number | undefined): string {
	if (typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0) return "";
	return `${Math.round(tps).toLocaleString("en-US")} t/s`;
}
