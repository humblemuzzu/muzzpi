import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AGENT_RUNS_CHANNEL, type RunSnapshot } from "../tools/lib/agent-channel";
import {
	CACHE_COMPACTION_MAX_AGE_ENV,
	computeFileLists,
	finalSummary,
	requestsSection,
	summaryInstruction,
	withPreviousExtensionFiles,
} from "../tools/lib/cache-compaction";
import { completeWords, findWord, splitArgs, unknownWord, type Word } from "../tools/lib/command-args";
import { CACHE_PING_CHANNEL, CACHE_PING_ENTRY, type CachePing } from "../tools/lib/prompt-cache";
import { SUB_AGENT_TOOLS_ENV } from "../tools/lib/sub-agent-prompt";
import { AgyKeepAlive, agyKeepAlivePolicy } from "./keep-alive";
import {
	AGY_API_ID,
	AGY_COMPACT_HARD_CAP_MARGIN,
	AGY_PROVIDER_ID,
	GEMINI_COMPACT_CEILING,
	SEED_MODELS,
	agyHardCompactCeiling,
	fetchAgyModels,
	stripEffortSuffix,
	toProviderModels,
} from "./models";
import { AGY_AUTO_COMPACT_OVERRIDE } from "./process";
import { AgyQuotaTracker, formatQuotaHudLabel, formatQuotaReport } from "./quota";
import { AgyAcpManager, type AgyRuntimeSnapshot, type PersistedAgyBinding } from "./session";

const LABEL_KEY = "agy-quota";
const LABEL_PRIORITY = 42;
const BINDING_ENTRY_TYPE = "agy-acp-binding";
const PREWARM_DELAY_MS = 150;
const CLAUDE_WARM_COMPACT_MAX_AGE_MS = 270_000;

const WORDS: Word[] = [
	{ name: "status", description: "show live AGY ACP session, model, and quota" },
	{ name: "quota", description: "refresh 5-hour and weekly AGY quota now" },
	{ name: "models", description: "refresh AGY model list from `agy models`" },
	{ name: "reset", description: "drop the current AGY ACP session binding" },
];

export function hasDivergedAcpSession(
	allEntries: ReadonlyArray<{ id?: string; type?: string; customType?: string; data?: unknown }>,
	targetEntryId: string | undefined,
	acpSessionId: string,
	syncedCount: number,
	lastMessageId: string | undefined,
): boolean {
	for (const entry of allEntries) {
		if (entry.type !== "custom" || entry.customType !== BINDING_ENTRY_TYPE) continue;
		if (targetEntryId && entry.id === targetEntryId) continue;
		const other = entry.data as Partial<PersistedAgyBinding> | undefined;
		if (!other || other.acpSessionId !== acpSessionId) continue;
		if (typeof other.syncedCount === "number" && other.syncedCount > syncedCount) return true;
		if (
			typeof other.syncedCount === "number" &&
			other.syncedCount === syncedCount &&
			lastMessageId &&
			other.lastMessageId &&
			other.lastMessageId !== lastMessageId
		) {
			return true;
		}
	}
	return false;
}

export interface AgyWarmCompactionCheck {
	snap: AgyRuntimeSnapshot;
	modelId: string;
	reason: string;
	aborted: boolean;
	branchEntries: ReadonlyArray<{
		id?: string;
		type?: string;
		customType?: string;
		data?: unknown;
		message?: { role?: string };
	}>;
	firstKeptEntryId: string;
	now?: number;
	env?: Record<string, string | undefined>;
}

export function agyWarmCompactionBlocker(check: AgyWarmCompactionCheck): string | undefined {
	if (check.reason === "overflow") return "overflow recovery";
	if (check.aborted) return "aborted";
	const { snap } = check;
	if (!snap.alive || !snap.attached || !snap.sessionId) return "no live AGY ACP session";
	if (!snap.lastTurnOk) return "last AGY turn did not complete cleanly";
	if (snap.currentModel && stripEffortSuffix(snap.currentModel) !== stripEffortSuffix(check.modelId)) {
		return "active model differs from ACP session";
	}
	const env = check.env ?? process.env;
	const overrideRaw = env[CACHE_COMPACTION_MAX_AGE_ENV];
	const overrideSec = Number(overrideRaw);
	const maxAgeMs =
		overrideRaw && Number.isFinite(overrideSec) && overrideSec >= 0
			? overrideSec * 1000
			: (agyKeepAlivePolicy(check.modelId)?.deadlineMs ?? CLAUDE_WARM_COMPACT_MAX_AGE_MS);
	const now = check.now ?? Date.now();
	const warmAt = snap.lastWarmAt ?? snap.lastRequestAt;
	if (!warmAt || now - warmAt > maxAgeMs) {
		return "cache entry likely expired";
	}
	const hardCap = agyHardCompactCeiling(check.modelId);
	if (snap.lastContextUsed !== undefined && snap.lastContextUsed >= hardCap - AGY_COMPACT_HARD_CAP_MARGIN) {
		return "context already near AGY auto-compact ceiling";
	}

	const firstKeptIdx = check.branchEntries.findIndex((e) => e.id === check.firstKeptEntryId);
	if (firstKeptIdx < 0) return "cut point not found on branch";

	let lastBindingIdx = -1;
	for (let i = check.branchEntries.length - 1; i >= 0; i--) {
		const entry = check.branchEntries[i];
		if (entry?.type === "compaction") break;
		if (entry?.type !== "custom" || entry.customType !== BINDING_ENTRY_TYPE) continue;
		const data = entry.data as Partial<PersistedAgyBinding> | undefined;
		if (data?.acpSessionId === snap.sessionId) {
			lastBindingIdx = i;
			break;
		}
	}
	if (lastBindingIdx < 0) return "no synced ACP binding on branch";

	let syncedAssistantIdx = -1;
	for (let i = lastBindingIdx + 1; i < check.branchEntries.length; i++) {
		const entry = check.branchEntries[i];
		if (entry?.type === "message" && entry.message?.role === "assistant") {
			syncedAssistantIdx = i;
			break;
		}
	}
	if (syncedAssistantIdx < 0) return "synced assistant turn missing on branch";

	for (let i = syncedAssistantIdx + 1; i < firstKeptIdx; i++) {
		const entry = check.branchEntries[i];
		if (
			entry?.type === "message" ||
			entry?.type === "custom_message" ||
			entry?.type === "bash_execution" ||
			entry?.type === "branch_summary" ||
			entry?.type === "context_edit" ||
			entry?.type === "compaction"
		) {
			return "unsynced messages to summarize";
		}
	}
	return undefined;
}

function isAgyModel(ctx: ExtensionContext | undefined): boolean {
	return ctx?.model?.provider === AGY_PROVIDER_ID;
}

function countLiveRuns(runs: unknown): number {
	return Array.isArray(runs)
		? (runs as RunSnapshot[]).filter((r) => r.status === "queued" || r.status === "running").length
		: 0;
}

export default function agyAcpExtension(pi: ExtensionAPI) {
	const isSubagent = Boolean(process.env[SUB_AGENT_TOOLS_ENV]?.trim());
	let ctxRef: ExtensionContext | undefined;
	let alive = true;
	let lastLabelText: string | null = null;
	let lastInUse: boolean | null = null;
	let prewarmTimer: ReturnType<typeof setTimeout> | undefined;

	const quota = new AgyQuotaTracker();
	const manager = new AgyAcpManager({
		onTurnComplete: () => {
			if (!isSubagent && alive && quota.shouldRefreshAfterTurn()) {
				void refreshQuotaHud(true);
			}
		},
		onBindingSaved: (record) => {
			try {
				pi.appendEntry(BINDING_ENTRY_TYPE, record);
			} catch {}
		},
	});

	const keepAlive = isSubagent
		? undefined
		: new AgyKeepAlive({
				now: Date.now,
				schedule: (fire, ms) => {
					const timer = setTimeout(fire, ms);
					timer.unref?.();
					return () => clearTimeout(timer);
				},
				ping: (sessionKey, model, signal) => manager.pingSession(sessionKey, model, signal),
				warmed: (model, usage, ttlMs) => {
					if (!alive) return;
					const ping: CachePing = { provider: AGY_PROVIDER_ID, model: model.id, ttlMs, usage };
					try {
						pi.appendEntry(CACHE_PING_ENTRY, ping);
						pi.events.emit(CACHE_PING_CHANNEL, ping);
					} catch {}
				},
			});

	const restoreBranchBinding = (ctx: ExtensionContext, options?: { forceFork?: boolean }): void => {
		const sessionId = ctx.sessionManager.getSessionId();
		const branchEntries = ctx.sessionManager.getBranch();
		const allEntries = ctx.sessionManager.getEntries() as Array<{
			id?: string;
			type?: string;
			customType?: string;
			data?: unknown;
		}>;
		for (let i = branchEntries.length - 1; i >= 0; i--) {
			const entry = branchEntries[i] as { id?: string; type?: string; customType?: string; data?: unknown };
			if (entry.type === "compaction") break;
			if (entry.type !== "custom" || entry.customType !== BINDING_ENTRY_TYPE) continue;
			const data = entry.data as Partial<PersistedAgyBinding> | undefined;
			if (
				data &&
				typeof data.piSessionId === "string" &&
				typeof data.acpSessionId === "string" &&
				typeof data.cwd === "string" &&
				typeof data.syncedCount === "number" &&
				typeof data.prefixHash === "string" &&
				typeof data.systemHash === "string" &&
				typeof data.toolsSignature === "string"
			) {
				const sameSession = data.piSessionId === sessionId;
				const diverged = hasDivergedAcpSession(
					allEntries,
					entry.id,
					data.acpSessionId,
					data.syncedCount,
					data.lastMessageId,
				);
				const mustFork = options?.forceFork === true || !sameSession || diverged || data.mustFork === true;
				if (!mustFork) {
					manager.restoreBinding(data as PersistedAgyBinding);
				} else if (typeof data.lastMessageId === "string" && data.lastMessageId.trim()) {
					manager.restoreBinding(data as PersistedAgyBinding, {
						mustFork: true,
						targetSessionId: sessionId,
					});
				} else if (!diverged) {
					manager.restoreBinding(data as PersistedAgyBinding, {
						mustFork: true,
						allowEndFork: true,
						targetSessionId: sessionId,
					});
				}
			}
			break;
		}
	};

	const paintHud = (force = false): void => {
		if (isSubagent || !alive || !ctxRef?.hasUI) return;
		const inUse = isAgyModel(ctxRef);
		if (!inUse && lastInUse === false && !force) return;
		if (!inUse) {
			if (lastLabelText !== null || lastInUse !== false) {
				lastLabelText = null;
				lastInUse = false;
				try {
					pi.events.emit("editor:remove-label", { key: LABEL_KEY });
				} catch {
					alive = false;
				}
			}
			return;
		}
		lastInUse = true;
		const snap = quota.snapshot;
		if (!snap) return;
		const formatted = formatQuotaHudLabel(snap, Date.now(), ctxRef.model?.id);
		if (!formatted) {
			if (lastLabelText !== null) {
				lastLabelText = null;
				try {
					pi.events.emit("editor:remove-label", { key: LABEL_KEY });
				} catch {
					alive = false;
				}
			}
			return;
		}
		if (!force && formatted.text === lastLabelText) return;
		lastLabelText = formatted.text;

		let styled = formatted.text;
		if (formatted.alert) {
			try {
				styled = ctxRef.ui.theme.fg(formatted.alert, formatted.text);
			} catch {}
		}
		try {
			pi.events.emit("editor:set-label", {
				key: LABEL_KEY,
				text: styled,
				position: "bottom",
				align: "left",
				priority: LABEL_PRIORITY,
			});
		} catch {
			alive = false;
		}
	};

	const refreshQuotaHud = async (force: boolean): Promise<void> => {
		if (isSubagent || !alive || !ctxRef?.hasUI || !isAgyModel(ctxRef)) return;
		await quota.fetch({ force });
		paintHud(true);
	};

	const catalogLookup = (ctx: ExtensionContext | undefined) =>
		ctx?.modelRegistry
			? (provider: string, id: string) => ctx.modelRegistry.find(provider, id) as any
			: undefined;

	const registerModels = (models = toProviderModels(SEED_MODELS)): void => {
		pi.registerProvider(AGY_PROVIDER_ID, {
			name: "Antigravity (agy acp)",
			baseUrl: "acp://agy",
			apiKey: "agy-local-signin",
			api: AGY_API_ID,
			models,
			streamSimple: (model, context, options) => manager.streamSimple(model, context, options),
		});
	};

	registerModels();

	const scheduleWarmAndQuota = (ctx: ExtensionContext, delayMs: number): void => {
		if (isSubagent || !alive || !ctx.hasUI || !isAgyModel(ctx)) return;
		if (prewarmTimer) clearTimeout(prewarmTimer);
		prewarmTimer = setTimeout(() => {
			prewarmTimer = undefined;
			if (!alive || !ctxRef || !isAgyModel(ctxRef)) return;
			void manager.prewarm(ctxRef.cwd).then(() => {
				if (alive && ctxRef && isAgyModel(ctxRef)) {
					void refreshQuotaHud(false);
				}
			});
		}, delayMs);
		prewarmTimer.unref?.();
	};

	let syncedCatalogPrices = false;
	pi.on("session_start", async (event, ctx) => {
		alive = true;
		ctxRef = ctx;
		manager.setUiContext(ctx);
		keepAlive?.forget({ resetStats: true });
		if (!syncedCatalogPrices) {
			syncedCatalogPrices = true;
			registerModels(toProviderModels(SEED_MODELS, catalogLookup(ctx)));
		}
		restoreBranchBinding(ctx, { forceFork: event.reason === "fork" });
		paintHud(true);
		scheduleWarmAndQuota(ctx, PREWARM_DELAY_MS);
	});

	pi.on("model_select", async (_event, ctx) => {
		alive = true;
		ctxRef = ctx;
		manager.setUiContext(ctx);
		keepAlive?.forget();
		paintHud(true);
		scheduleWarmAndQuota(ctx, 0);
	});

	pi.on("agent_start", () => {
		keepAlive?.onTurnStart();
	});

	pi.on("agent_end", (_event, ctx) => {
		manager.cancelActiveTurn(ctx.sessionManager.getSessionId(), "Pi agent turn ended");
	});

	pi.on("agent_settled", (event, ctx) => {
		if (!keepAlive || !alive) return;
		const aborted = Boolean((event as { aborted?: boolean } | undefined)?.aborted);
		if (aborted || !isAgyModel(ctx) || !ctx.model) {
			keepAlive.forget();
			return;
		}
		const sessionId = ctx.sessionManager.getSessionId();
		const snap = manager.getSnapshot(sessionId);
		if (!snap.sessionId || !snap.attached || !snap.lastTurnOk || !snap.lastRequestAt) {
			keepAlive.forget();
			return;
		}
		const promptTokens = snap.lastContextUsed ?? ctx.getContextUsage()?.tokens ?? 0;
		keepAlive.onTurnEnd({
			sessionKey: sessionId,
			model: ctx.model,
			promptTokens,
			at: snap.lastRequestAt,
		});
	});

	if (keepAlive) {
		pi.events.on(AGENT_RUNS_CHANNEL, (runs) => {
			if (!alive) return;
			keepAlive.onBackgroundRuns(countLiveRuns(runs));
		});
	}

	pi.on("session_tree", async (_event, ctx) => {
		keepAlive?.forget();
		await manager.resetSession(ctx.sessionManager.getSessionId());
		restoreBranchBinding(ctx, { forceFork: true });
	});

	pi.on("session_before_compact", async (event, ctx) => {
		if (!alive || !isAgyModel(ctx) || !ctx.model) return undefined;
		keepAlive?.forget();
		const sessionId = ctx.sessionManager.getSessionId();
		const snap = manager.getSnapshot(sessionId);
		const blocker = agyWarmCompactionBlocker({
			snap,
			modelId: ctx.model.id,
			reason: event.reason,
			aborted: event.signal.aborted,
			branchEntries: event.branchEntries as AgyWarmCompactionCheck["branchEntries"],
			firstKeptEntryId: event.preparation.firstKeptEntryId,
		});
		if (blocker) {
			if (ctx.hasUI) ctx.ui.notify(`Compacting without AGY cache: ${blocker}.`, "info");
			return undefined;
		}

		const { preparation } = event;
		const instruction = summaryInstruction(
			preparation.previousSummary !== undefined,
			event.customInstructions,
		);
		const res = await manager.compactSession(sessionId, ctx.model, instruction, {
			signal: event.signal,
			validate: (text) => (text.includes("## Goal") ? undefined : "reply was not a checkpoint summary"),
		});
		if (!res.ok) {
			if (!res.aborted && ctx.hasUI) {
				ctx.ui.notify(`Compacting without AGY cache: ${res.reason}.`, "info");
			}
			return undefined;
		}

		const { readFiles, modifiedFiles } = computeFileLists(
			withPreviousExtensionFiles(preparation.fileOps, event.branchEntries),
		);
		const requests = requestsSection(
			[...preparation.messagesToSummarize, ...preparation.turnPrefixMessages],
			preparation.previousSummary,
		);
		if (ctx.hasUI) {
			ctx.ui.notify(
				`Compacted from AGY prompt cache: ${res.usage.cacheRead.toLocaleString()} cached, ${res.usage.input.toLocaleString()} uncached.`,
				"info",
			);
		}
		return {
			compaction: {
				summary: finalSummary(res.text, requests, readFiles, modifiedFiles),
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				usage: res.usage,
				details: {
					readFiles,
					modifiedFiles,
					fromAgyCache: {
						acpSessionId: res.acpSessionId,
						cacheRead: res.usage.cacheRead,
						input: res.usage.input,
						output: res.usage.output,
					},
				},
			},
		};
	});

	pi.on("session_compact", async (_event, ctx) => {
		keepAlive?.forget();
		await manager.resetSession(ctx.sessionManager.getSessionId());
	});

	pi.on("session_shutdown", async () => {
		alive = false;
		keepAlive?.forget({ resetStats: true });
		if (prewarmTimer) {
			clearTimeout(prewarmTimer);
			prewarmTimer = undefined;
		}
		ctxRef = undefined;
		lastLabelText = null;
		lastInUse = null;
		manager.setUiContext(undefined);
		await manager.shutdown();
	});

	pi.on("cache_warming_decision", (_event, ctx) => {
		if (isAgyModel(ctx)) return { action: "stop" };
		return undefined;
	});

	if (isSubagent) return;

	pi.registerCommand("agy", {
		description: "Antigravity ACP status, live quota, model refresh, and session reset",
		getArgumentCompletions: (prefix) => completeWords(WORDS, prefix),
		handler: async (args, ctx) => {
			alive = true;
			ctxRef = ctx;
			manager.setUiContext(ctx);
			const { word } = splitArgs(args);
			const found = word ? findWord(WORDS, word) : undefined;
			if (word && !found) {
				ctx.ui.notify(unknownWord("agy", word, WORDS), "error");
				return;
			}

			if (found?.name === "reset") {
				keepAlive?.forget();
				await manager.resetSession(ctx.sessionManager.getSessionId());
				ctx.ui.notify("Antigravity ACP session binding cleared. Next turn starts fresh.", "info");
				return;
			}

			if (found?.name === "models") {
				try {
					const discovered = await fetchAgyModels();
					registerModels(toProviderModels(discovered, catalogLookup(ctx)));
					ctx.ui.notify(
						`Refreshed ${discovered.length} Antigravity models: ${discovered.map((m) => m.id).join(", ")}`,
						"info",
					);
				} catch (err) {
					ctx.ui.notify(
						`Could not refresh AGY models: ${err instanceof Error ? err.message : String(err)}`,
						"error",
					);
				}
				return;
			}

			if (found?.name === "quota") {
				const snap = await quota.fetch({ force: true });
				paintHud(true);
				if (!snap) {
					ctx.ui.notify("Could not read `agy usage --json`. Is `agy` installed and signed in?", "error");
					return;
				}
				ctx.ui.notify(formatQuotaReport(snap), "info");
				return;
			}

			const snap = manager.getSnapshot(ctx.sessionManager.getSessionId());
			const ka = keepAlive?.getStatus();
			const kaLine = !ka || !ka.enabled
				? "disabled (PI_AGY_KEEPALIVE=0)"
				: ka.armed && ka.intervalMs
					? `armed (${Math.round(ka.intervalMs / 1000)}s interval · ${ka.pingsLeft ?? "auto"} left · warmed ${ka.warmCount}×)`
					: `idle (fires on background runs · warmed ${ka.warmCount}×)`;
			const lines = [
				"Antigravity ACP (safe mode · Option B)",
				"",
				`   process    : ${snap.alive ? `alive (${snap.agentVersion ?? "agy"})` : "idle (starts on first AGY turn)"}`,
				`   session    : ${snap.sessionId ?? "none"}`,
				`   model      : ${snap.currentModel ? `${snap.currentModel}${snap.currentThought ? ` (${snap.currentThought})` : ""}` : "not selected yet"}`,
				`   tier       : ${snap.tierName ?? "unknown"}`,
				`   pi tools   : ${snap.bridgedTools} bridged over loopback MCP`,
				`   compaction : ${Math.round(GEMINI_COMPACT_CEILING / 1000)}k Pi warm-cache / ${AGY_AUTO_COMPACT_OVERRIDE} AGY cap`,
				`   keep-alive : ${kaLine}`,
			];
			const q = await quota.fetch({ force: false });
			if (q) {
				lines.push("", formatQuotaReport(q));
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
