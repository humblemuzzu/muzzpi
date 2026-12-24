import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AGENT_RUNS_CHANNEL, type RunSnapshot } from "./tools/lib/agent-channel";
import { isPlainObject, isPlanRequest, PAYLOAD_LOG_ENV, writePayloadLog } from "./tools/lib/anthropic-sub";
import {
	buildSummaryPayload,
	cacheCompactionBlocker,
	computeFileLists,
	finalSummary,
	requestsSection,
	summaryInstruction,
	summaryMaxTokens,
	withPreviousExtensionFiles,
} from "./tools/lib/cache-compaction";
import {
	CACHE_PING_CHANNEL,
	CACHE_PING_ENTRY,
	type CachePing,
	KeepAlive,
	idleTtlThresholdSec,
	logPrefixBreak,
	pingBudget,
	pingStreamOptions,
	type PrefixDigest,
	prefixBreak,
	prefixDigest,
} from "./tools/lib/prompt-cache";
import { SUB_AGENT_TOOLS_ENV } from "./tools/lib/sub-agent-prompt";

function report(ctx: ExtensionContext, message: string): void {
	if (ctx.hasUI) ctx.ui.notify(message, "info");
}

function liveRuns(runs: unknown): number {
	return Array.isArray(runs) ? (runs as RunSnapshot[]).filter((run) => run.status === "queued" || run.status === "running").length : 0;
}

export default function promptCache(pi: ExtensionAPI) {
	let contextMessages: readonly unknown[] | undefined;
	let current: ExtensionContext | undefined;
	const child = Boolean(process.env[SUB_AGENT_TOOLS_ENV]?.trim());
	let lastPrefix: PrefixDigest | undefined;
	let lastPrefixKey: string | undefined;
	let lastUsage: { key: string; cacheRead: number; at: number } | undefined;

	const keepAlive = new KeepAlive({
		now: Date.now,
		schedule: (fire, ms) => {
			const timer = setTimeout(fire, ms);
			timer.unref?.();
			return () => clearTimeout(timer);
		},
		budget: (promptTokens, ttlMs) => (current?.model ? pingBudget(current.model, promptTokens, ttlMs) : 0),
		ping: async (capture, payload, signal) => {
			const ctx = current;
			const model = ctx?.model;
			if (!ctx || !model || model.id !== capture.modelId || ctx.sessionManager.getSessionId() !== capture.sessionId) return undefined;
			const reply = await ctx.modelRegistry.streamSimple(model, { messages: [] }, pingStreamOptions(capture, payload, signal)).result();
			return reply.stopReason === "error" || reply.stopReason === "aborted" ? undefined : reply.usage;
		},
		warmed: (capture, usage, ttlMs) => {
			const ping: CachePing = { provider: current?.model?.provider ?? "anthropic", model: capture.modelId, ttlMs, usage };
			pi.appendEntry(CACHE_PING_ENTRY, ping);
			pi.events.emit(CACHE_PING_CHANNEL, ping);
		},
	});

	const forget = () => {
		contextMessages = undefined;
		lastPrefix = undefined;
		lastPrefixKey = undefined;
		lastUsage = undefined;
		keepAlive.forget();
	};
	pi.on("session_start", (_event, ctx) => {
		current = ctx;
		forget();
	});
	pi.on("session_tree", forget);
	pi.on("session_compact", forget);
	pi.on("model_select", forget);
	pi.on("session_shutdown", () => {
		forget();
		current = undefined;
	});

	pi.on("agent_start", () => keepAlive.turn(true));
	pi.on("agent_settled", () => keepAlive.turn(false));
	pi.events.on(AGENT_RUNS_CHANNEL, (runs) => keepAlive.backgroundRuns(liveRuns(runs)));
	if (!child) {
		pi.events.on(CACHE_PING_CHANNEL, (raw) => {
			const ping = raw as Partial<CachePing> | undefined;
			if (!ping || typeof ping.provider !== "string" || typeof ping.model !== "string") return;
			if (ping.provider !== "antigravity" && ping.provider !== "deepseek" && ping.provider !== "fireworks") return;
			const key = `${ping.provider}/${ping.model}`;
			const cr = ping.usage?.cacheRead ?? 0;
			if (lastUsage && lastUsage.key === key) {
				lastUsage = { key, cacheRead: Math.max(lastUsage.cacheRead, cr), at: Date.now() };
			} else if (cr > 0) {
				lastUsage = { key, cacheRead: cr, at: Date.now() };
			}
		});
	}

	pi.on("context", (event) => {
		contextMessages = event.messages;
		return undefined;
	});

	pi.on("before_provider_request", (event, ctx) => {
		const payload = event.payload;
		const model = ctx.model;
		if (!isPlainObject(payload) || !model) return undefined;
		const provider = model.provider;
		const isPlan = Boolean(contextMessages && isPlanRequest(ctx) && payload.model === model.id);
		if (isPlan) {
			current = ctx;
			keepAlive.request({
				payload,
				messages: contextMessages!,
				sessionId: ctx.sessionManager.getSessionId(),
				modelId: model.id,
				at: Date.now(),
			});
		}
		if (!child && Array.isArray(payload.messages) && (isPlan || payload.model === model.id)) {
			const key = `${provider}/${model.id}`;
			const digest = prefixDigest(payload);
			const broke = lastPrefix && lastPrefixKey === key && prefixBreak(lastPrefix, digest, payload.messages);
			if (broke) {
				logPrefixBreak({
					at: new Date().toISOString(),
					session: ctx.sessionManager.getSessionId(),
					provider,
					model: model.id,
					...broke,
					before: lastPrefix.messages.length,
					after: digest.messages.length,
				});
			}
			lastPrefix = digest;
			lastPrefixKey = key;
		}
		contextMessages = undefined;
		return undefined;
	});

	pi.on("message_end", (event, ctx) => {
		const message = event.message as { role?: string; provider?: string; model?: string; usage?: { input: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number } };
		if (message.role !== "assistant" || !message.usage) return undefined;
		const provider = message.provider ?? ctx.model?.provider;
		const modelId = message.model ?? ctx.model?.id ?? "unknown";
		if (provider === "anthropic") keepAlive.answered(message.usage);
		if (!child && (provider === "antigravity" || provider === "deepseek" || provider === "fireworks")) {
			const now = Date.now();
			const key = `${provider}/${modelId}`;
			const cr = message.usage.cacheRead ?? 0;
			const inp = message.usage.input ?? 0;
			if (lastUsage && lastUsage.key === key && lastUsage.cacheRead > 30_000 && cr < lastUsage.cacheRead * 0.5 && inp > 10_000) {
				const gapSec = Math.round((now - lastUsage.at) / 1000);
				const ttlSec = idleTtlThresholdSec(provider, modelId);
				logPrefixBreak({
					at: new Date(now).toISOString(),
					session: ctx.sessionManager.getSessionId(),
					provider,
					model: modelId,
					part: gapSec > ttlSec ? "idle_ttl" : "unexpected_drop",
					gapSec,
					prevCacheRead: lastUsage.cacheRead,
					cacheRead: cr,
					input: inp,
				});
				lastUsage = { key, cacheRead: cr, at: now };
			} else if (cr > 0) {
				lastUsage = { key, cacheRead: cr, at: now };
			}
		}
		return undefined;
	});

	if (child) return;

	pi.on("session_before_compact", async (event, ctx) => {
		const model = ctx.model;
		const capture = keepAlive.capture;
		if (!model || !isPlanRequest(ctx)) return undefined;
		const { preparation } = event;
		const maxTokens = summaryMaxTokens(
			preparation.settings.reserveTokens,
			model.maxTokens,
			model.contextWindow,
			preparation.tokensBefore,
		);
		const blocker = cacheCompactionBlocker({
			capture,
			ttlMs: keepAlive.lifetimeMs ?? 0,
			now: Date.now(),
			sessionId: ctx.sessionManager.getSessionId(),
			modelId: model.id,
			reason: event.reason,
			needed: [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages],
			maxTokens,
			aborted: event.signal.aborted,
			env: process.env,
		});
		if (blocker || !capture) {
			report(ctx, `Compacting without the prompt cache: ${blocker}.`);
			return undefined;
		}

		const instruction = summaryInstruction(preparation.previousSummary !== undefined, event.customInstructions);
		const payload = buildSummaryPayload(capture.payload, instruction, maxTokens);
		const logPath = process.env[PAYLOAD_LOG_ENV];
		if (logPath) writePayloadLog(logPath, payload);
		try {
			const response = await ctx.modelRegistry
				.streamSimple(
					model,
					{ messages: [{ role: "user", content: [{ type: "text", text: instruction }], timestamp: Date.now() }] },
					{ signal: event.signal, onPayload: () => payload },
				)
				.result();
			const text = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
			if (response.stopReason !== "stop" || response.content.some((block) => block.type === "toolCall")) {
				report(ctx, `Compacting without the prompt cache: the summary request ended with ${response.stopReason}.`);
				return undefined;
			}
			if (!text.includes("## Goal")) {
				report(ctx, "Compacting without the prompt cache: the reply was not a checkpoint summary.");
				return undefined;
			}
			const { readFiles, modifiedFiles } = computeFileLists(withPreviousExtensionFiles(preparation.fileOps, event.branchEntries));
			const requests = requestsSection([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages], preparation.previousSummary);
			report(ctx, `Compacted from the prompt cache: ${response.usage.cacheRead} tokens read, ${response.usage.cacheWrite} written.`);
			return {
				compaction: {
					summary: finalSummary(text, requests, readFiles, modifiedFiles),
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					usage: response.usage,
					details: {
						readFiles,
						modifiedFiles,
						fromCapture: { at: capture.at, ttlMs: keepAlive.lifetimeMs, cacheRead: response.usage.cacheRead, cacheWrite: response.usage.cacheWrite },
					},
				},
			};
		} catch (error) {
			report(ctx, `Compacting without the prompt cache: ${error instanceof Error ? error.message : String(error)}.`);
			return undefined;
		}
	});
}
