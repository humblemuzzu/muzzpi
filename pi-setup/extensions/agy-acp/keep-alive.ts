import { calculateCost, type Api, type Model, type Usage } from "@earendil-works/pi-ai";
import { stripEffortSuffix } from "./models";

export const AGY_KEEPALIVE_OFF_ENV = "PI_AGY_KEEPALIVE";
export const AGY_KEEPALIVE_PROMPT =
	"Cache keepalive ping while background tasks run. Ignore and reply with only: ok";

// Live agy 1.6.2 measurement: AGY re-bills ~2.3k uncached tokens per turn (GH #2155) plus a tiny reply.
const AGY_PING_UNCACHED_OVERHEAD = 2_400;
const AGY_PING_OUTPUT_ESTIMATE = 40;
const MAX_REBUILD_BUDGET_FRACTION = 0.7;
const BUSY_RETRY_MS = 250;

export interface AgyKeepAlivePolicy {
	readonly intervalMs: number;
	readonly deadlineMs: number;
	readonly minPromptTokens: number;
	readonly maxPings: number;
}

const POLICIES: Readonly<Record<string, AgyKeepAlivePolicy>> = {
	"gemini-4-neon": {
		intervalMs: 10 * 60_000,
		deadlineMs: 14 * 60_000,
		minPromptTokens: 80_000,
		maxPings: 12,
	},
	"gemini-pro-orchestrator-neon": {
		intervalMs: 10 * 60_000,
		deadlineMs: 14 * 60_000,
		minPromptTokens: 80_000,
		maxPings: 12,
	},
	"gemini-helium": {
		intervalMs: 75_000,
		deadlineMs: 95_000,
		minPromptTokens: 100_000,
		maxPings: 12,
	},
	"gemini-4-helium": {
		intervalMs: 75_000,
		deadlineMs: 95_000,
		minPromptTokens: 100_000,
		maxPings: 12,
	},
	"gemini-4-hydrogen": {
		intervalMs: 150_000,
		deadlineMs: 210_000,
		minPromptTokens: 100_000,
		maxPings: 12,
	},
	"gemini-4-carbon": {
		intervalMs: 10 * 60_000,
		deadlineMs: 14 * 60_000,
		minPromptTokens: 80_000,
		maxPings: 12,
	},
	"gemini-pro-orchestrator": {
		intervalMs: 10 * 60_000,
		deadlineMs: 14 * 60_000,
		minPromptTokens: 80_000,
		maxPings: 12,
	},
};

export function isAgyKeepAliveDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env[AGY_KEEPALIVE_OFF_ENV]?.trim().toLowerCase();
	return raw === "0" || raw === "false" || raw === "off" || raw === "no";
}

export function agyKeepAlivePolicy(modelId: string | undefined): AgyKeepAlivePolicy | undefined {
	if (!modelId) return undefined;
	return POLICIES[stripEffortSuffix(modelId)];
}

function priceTokens(model: Model<Api>, tokens: Partial<Usage>): number {
	const usage: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...tokens,
	};
	return calculateCost(model, usage).total;
}

/**
 * Maximum keep-alive pings whose combined cost stays within 70% of the single
 * cold rebuild they prevent, accounting for AGY's ~2.4k uncached per-turn floor.
 */
export function agyPingBudget(
	model: Model<Api>,
	promptTokens: number,
	policy: AgyKeepAlivePolicy,
): number {
	if (promptTokens < policy.minPromptTokens) return 0;
	const pingCost = priceTokens(model, {
		input: AGY_PING_UNCACHED_OVERHEAD,
		cacheRead: promptTokens,
		output: AGY_PING_OUTPUT_ESTIMATE,
	});
	const rebuildSavings =
		priceTokens(model, { input: promptTokens }) - priceTokens(model, { cacheRead: promptTokens });
	if (pingCost <= 0 || rebuildSavings <= 0) return 0;
	const affordable = Math.floor((rebuildSavings * MAX_REBUILD_BUDGET_FRACTION) / pingCost);
	return Math.max(0, Math.min(policy.maxPings, affordable));
}

export type AgyPingResult =
	| { kind: "hit"; usage: Usage }
	| { kind: "miss"; usage: Usage }
	| { kind: "busy" }
	| { kind: "cancelled" }
	| { kind: "terminal" }
	| { kind: "transient" };

export interface AgyKeepAliveDeps {
	now(): number;
	schedule(fire: () => void, ms: number): () => void;
	policy?(modelId: string): AgyKeepAlivePolicy | undefined;
	ping(sessionKey: string, model: Model<Api>, signal: AbortSignal): Promise<AgyPingResult>;
	warmed(model: Model<Api>, usage: Usage, intervalMs: number): void;
	isDisabled?(): boolean;
}

export interface AgyKeepAliveStatus {
	enabled: boolean;
	armed: boolean;
	modelId?: string;
	intervalMs?: number;
	pingsLeft?: number;
	warmCount: number;
	liveRuns: number;
}

interface TrackedWait {
	sessionKey: string;
	model: Model<Api>;
	policy: AgyKeepAlivePolicy;
	lastAt: number;
	promptTokens: number;
}

export class AgyKeepAlive {
	private wait?: TrackedWait;
	private turnActive = false;
	private liveRuns = 0;
	private pingsLeft?: number;
	private abandoned = false;
	private retried = false;
	private warmCount = 0;
	private cancelTimer?: () => void;
	private inFlight?: AbortController;

	constructor(private readonly deps: AgyKeepAliveDeps) {}

	getStatus(): AgyKeepAliveStatus {
		const enabled = !(this.deps.isDisabled?.() ?? isAgyKeepAliveDisabled());
		return {
			enabled,
			armed: Boolean(enabled && this.wait && !this.abandoned && !this.turnActive && this.liveRuns > 0),
			modelId: this.wait?.model.id,
			intervalMs: this.wait?.policy.intervalMs,
			pingsLeft: this.pingsLeft,
			warmCount: this.warmCount,
			liveRuns: this.liveRuns,
		};
	}

	onTurnStart(): void {
		this.turnActive = true;
		this.cancelTimer?.();
		this.cancelTimer = undefined;
		this.inFlight?.abort();
	}

	onTurnEnd(info: { sessionKey: string; model: Model<Api>; promptTokens: number; at?: number }): void {
		this.turnActive = false;
		this.cancelTimer?.();
		this.cancelTimer = undefined;
		this.inFlight?.abort();
		this.pingsLeft = undefined;
		this.abandoned = false;
		this.retried = false;

		if (this.deps.isDisabled?.() ?? isAgyKeepAliveDisabled()) {
			this.wait = undefined;
			return;
		}
		const policy = (this.deps.policy ?? agyKeepAlivePolicy)(info.model.id);
		if (!policy || info.promptTokens < policy.minPromptTokens) {
			this.wait = undefined;
			return;
		}
		this.wait = {
			sessionKey: info.sessionKey,
			model: info.model,
			policy,
			lastAt: info.at ?? this.deps.now(),
			promptTokens: info.promptTokens,
		};
		if (this.liveRuns > 0 && !this.inFlight) this.reschedule();
	}

	onBackgroundRuns(live: number): void {
		const next = Math.max(0, live);
		this.liveRuns = next;
		if (next === 0) {
			this.cancelTimer?.();
			this.cancelTimer = undefined;
			this.inFlight?.abort();
			return;
		}
		if (this.canWait() && !this.cancelTimer && !this.inFlight) {
			this.reschedule();
		}
	}

	forget(options?: { resetStats?: boolean }): void {
		this.cancelTimer?.();
		this.cancelTimer = undefined;
		this.inFlight?.abort();
		this.wait = undefined;
		this.pingsLeft = undefined;
		this.abandoned = false;
		this.retried = false;
		this.turnActive = false;
		if (options?.resetStats) {
			this.warmCount = 0;
			this.liveRuns = 0;
		}
	}

	private canWait(): boolean {
		return (
			!(this.deps.isDisabled?.() ?? isAgyKeepAliveDisabled()) &&
			!this.turnActive &&
			this.liveRuns > 0 &&
			!this.abandoned &&
			this.wait !== undefined
		);
	}

	private reschedule(targetAt?: number): void {
		this.cancelTimer?.();
		this.cancelTimer = undefined;
		const w = this.wait;
		if (!w || !this.canWait()) return;
		const due = (targetAt ?? w.lastAt + w.policy.intervalMs) - this.deps.now();
		this.cancelTimer = this.deps.schedule(() => {
			this.cancelTimer = undefined;
			void this.refresh().catch(() => undefined);
		}, Math.max(0, due));
	}

	private async refresh(): Promise<void> {
		const w = this.wait;
		if (!w || !this.canWait() || this.inFlight) return;
		const sentAt = this.deps.now();
		const deadline = w.lastAt + w.policy.deadlineMs;
		this.pingsLeft ??= agyPingBudget(w.model, w.promptTokens, w.policy);
		if (sentAt > deadline || this.pingsLeft <= 0) {
			this.abandoned = true;
			return;
		}
		this.pingsLeft--;
		const controller = new AbortController();
		this.inFlight = controller;
		let result: AgyPingResult;
		try {
			result = await this.deps.ping(w.sessionKey, w.model, controller.signal);
		} catch {
			result = { kind: "transient" };
		} finally {
			if (this.inFlight === controller) this.inFlight = undefined;
		}

		// Only reschedule on a local abort (e.g. liveRuns 0->1 flap); an unsolicited "cancelled" abandons cleanly.
		if (controller.signal.aborted) {
			if (this.wait === w && this.canWait() && !this.cancelTimer) {
				if ((this.pingsLeft ?? 1) > 0) this.reschedule();
				else this.abandoned = true;
			} else if (this.wait && this.wait !== w && this.canWait() && !this.cancelTimer) {
				this.reschedule();
			}
			return;
		}
		if (this.wait !== w || !this.canWait()) {
			if (this.wait && this.wait !== w && this.canWait() && !this.cancelTimer) {
				this.reschedule();
			}
			return;
		}

		if (result.kind === "cancelled" || result.kind === "terminal") {
			this.abandoned = true;
			return;
		}

		if (result.kind === "busy") {
			this.pingsLeft++;
			const retryAt = this.deps.now() + BUSY_RETRY_MS;
			if (retryAt <= deadline) this.reschedule(retryAt);
			else this.abandoned = true;
			return;
		}

		if (result.kind === "transient") {
			if (this.retried) {
				this.abandoned = true;
				return;
			}
			this.retried = true;
			this.pingsLeft++;
			const retryAt = sentAt + Math.max(1_000, Math.floor((deadline - sentAt) / 2));
			if (retryAt <= deadline) this.reschedule(retryAt);
			else this.abandoned = true;
			return;
		}

		this.retried = false;
		// Anchor next interval to prefill start (sentAt), not response end, so response latency never eats TTL margin.
		w.lastAt = sentAt;
		const nextPrompt = result.usage.input + result.usage.cacheRead + result.usage.cacheWrite;
		if (nextPrompt > 0) w.promptTokens = nextPrompt;
		if (result.kind === "miss") {
			this.abandoned = true;
			return;
		}
		this.warmCount++;
		this.deps.warmed(w.model, result.usage, w.policy.intervalMs);
		if (this.pingsLeft > 0) this.reschedule();
		else this.abandoned = true;
	}
}
