import {
	calculateCost,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
	withoutInitialSystemMessage,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type ThinkingContent,
	type Tool,
	type ToolCall,
	type ToolResultMessage,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AGY_KEEPALIVE_PROMPT, type AgyPingResult } from "./keep-alive";
import {
	MCP_BRIDGE_NAME,
	POLL_TOOL_NAME,
	PiMcpBridge,
	type IncomingPiToolCall,
	type McpBridgeRoute,
	type McpToolResult,
} from "./mcp-bridge";
import { AGY_COMPACT_HARD_CAP_MARGIN, agyHardCompactCeiling, mapThinkingLevelToAcp, stripEffortSuffix } from "./models";
import { AcpClient, type AcpClientOptions } from "./process";
import {
	flattenConfigChoices,
	isRecord,
	redactSecrets,
	type AcpConfigOption,
	type AcpElicitationParams,
	type AcpElicitationResult,
	type AcpPromptBlock,
	type AcpPromptResult,
	type AcpPromptUsage,
	type AcpRequestPermissionParams,
	type AcpRequestPermissionResult,
	type AcpSessionMeta,
	type AcpSessionUpdateNotification,
} from "./protocol";
import {
	buildEphemeralSystemAppend,
	buildInterveningContextDelta,
	buildOptionBSystemAppend,
	buildPriorContextHandoff,
	extractDeduplicatedPiPrompt,
	findTrailingUserRunStart,
	formatDetachedToolResults,
	formatSteerAddendum,
	hashPrefix,
	hashText,
	userMessageToPromptBlocks,
} from "./prompt";

const TOOL_BATCH_COALESCE_MS = 8;
const TOOL_BATCH_MAX_WAIT_MS = 24;
const MCP_PRELOAD_WAIT_MS = 250;
const MCP_PRELOAD_RETRY_WAIT_MS = 1_000;
const PING_TIMEOUT_MS = 20_000;
const PING_CANCEL_ABORT_MS = 2_500;
const PING_DRAIN_TIMEOUT_MS = 3_000;
const COMPACT_TIMEOUT_MS = 120_000;

export type AgyCompactResult =
	| { ok: true; text: string; usage: Usage; acpSessionId: string }
	| { ok: false; reason: string; aborted?: boolean };

export interface PersistedAgyBinding {
	piSessionId: string;
	acpSessionId: string;
	cwd: string;
	syncedCount: number;
	prefixHash: string;
	systemHash: string;
	toolsSignature: string;
	lastMessageId?: string;
	mustFork?: boolean;
}

export interface AgySessionBinding {
	acpSessionId: string;
	cwd: string;
	attached: boolean;
	syncedCount: number;
	prefixHash: string;
	systemHash: string;
	toolsSignature: string;
	configOptions: AcpConfigOption[];
	route?: McpBridgeRoute;
	currentModel?: string;
	currentThought?: string;
	tierName?: string;
	lastMessageId?: string;
	mustFork?: boolean;
	allowEndFork?: boolean;
	lastContextUsed?: number;
	lastRequestAt?: number;
	lastWarmAt?: number;
	lastTurnOk?: boolean;
}

export interface AgyRuntimeSnapshot {
	alive: boolean;
	binaryPath?: string;
	agentVersion?: string;
	sessionId?: string;
	attached: boolean;
	cwd?: string;
	tierName?: string;
	currentModel?: string;
	currentThought?: string;
	bridgedTools: number;
	lastContextUsed?: number;
	lastRequestAt?: number;
	lastWarmAt?: number;
	lastTurnOk?: boolean;
}

interface ActiveTurnSink {
	onThinking: (delta: string) => void;
	onText: (delta: string) => void;
	onToolBatch: (calls: IncomingPiToolCall[]) => void;
	onPromptDone: (
		result: AcpPromptResult,
		contextUsed: number | undefined,
		lastMessageId: string | undefined,
	) => void;
	onPromptError: (error: Error, aborted: boolean) => void;
}

interface ActiveTurnController {
	readonly sessionId: string;
	readonly key: string;
	readonly route?: McpBridgeRoute;
	readonly suspendedIds: Set<string>;
	attachSink: (sink: ActiveTurnSink) => void;
	detachSink: () => void;
	consumeStepUsage: (finalUsage?: AcpPromptUsage) => {
		usage: AcpPromptUsage | undefined;
		contextUsed: number | undefined;
		isPerStepDelta: boolean;
	};
	cancel: (reason?: string) => void;
}

function collectTrailingToolResults(messages: readonly Message[]): ToolResultMessage[] {
	const out: ToolResultMessage[] = [];
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i]!;
		if (msg.role === "toolResult") {
			out.unshift(msg);
			continue;
		}
		break;
	}
	return out;
}

function collectPendingToolTurn(
	messages: readonly Message[],
	suspendedIds: ReadonlySet<string>,
): { matched: ToolResultMessage[]; steers: Message[] } {
	let idx = messages.length - 1;
	const steers: Message[] = [];
	while (idx >= 0 && messages[idx]!.role === "user") {
		steers.unshift(messages[idx]!);
		idx -= 1;
	}
	const results: ToolResultMessage[] = [];
	while (idx >= 0 && messages[idx]!.role === "toolResult") {
		results.unshift(messages[idx]! as ToolResultMessage);
		idx -= 1;
	}
	const matched = results.filter((m) => suspendedIds.has(m.toolCallId));
	return matched.length > 0 ? { matched, steers } : { matched: [], steers: [] };
}

function toolResultToMcp(msg: ToolResultMessage): McpToolResult {
	const content: McpToolResult["content"] = [];
	for (const item of msg.content ?? []) {
		if (item.type === "text") {
			content.push({ type: "text", text: item.text });
		} else if (item.type === "image" && item.data && item.mimeType) {
			content.push({ type: "image", data: item.data, mimeType: item.mimeType });
		}
	}
	if (content.length === 0) {
		content.push({ type: "text", text: msg.isError ? "Tool execution failed." : "(no output)" });
	}
	return { content, isError: msg.isError };
}

const PI_BRIDGE_SERVER_RE = new RegExp(`^${MCP_BRIDGE_NAME}(?:_[0-9a-f]{8})?$`, "i");
const PI_BRIDGE_SCHEMA_PATH_RE = new RegExp(`[/\\\\]mcp[/\\\\]${MCP_BRIDGE_NAME}(?:_[0-9a-f]{8})?[/\\\\]`, "i");
const AGY_STEP_MEDIA_PATH_RE = /[/\\]\.gemini[/\\]antigravity-cli[/\\]brain[/\\][^/\\]+[/\\]\.system_generated[/\\]steps[/\\]\d+[/\\]media_/i;

export function isInternalPiMcpCall(
	toolCall: {
		name?: string;
		title?: string;
		args?: unknown;
		rawInput?: unknown;
		locations?: Array<{ path?: string }>;
	} | undefined,
): boolean {
	if (!toolCall) return false;
	const name = (toolCall.name ?? "").toLowerCase();
	const title = (toolCall.title ?? "").toLowerCase();
	if (name.startsWith(`mcp_${MCP_BRIDGE_NAME}_`) || title.startsWith(`mcp_${MCP_BRIDGE_NAME}_`)) {
		return true;
	}
	const input = isRecord(toolCall.args)
		? toolCall.args
		: isRecord(toolCall.rawInput)
			? toolCall.rawInput
			: undefined;

	if (name === "call_mcp_tool") {
		const srv =
			typeof input?.ServerName === "string"
				? input.ServerName
				: typeof input?.serverName === "string"
					? input.serverName
					: undefined;
		if (srv && PI_BRIDGE_SERVER_RE.test(srv)) return true;
	}

	if (name === "read_file") {
		const filePath =
			typeof input?.Path === "string"
				? input.Path
				: typeof input?.path === "string"
					? input.path
					: toolCall.locations?.[0]?.path;
		if (filePath && (PI_BRIDGE_SCHEMA_PATH_RE.test(filePath) || AGY_STEP_MEDIA_PATH_RE.test(filePath))) return true;
	}
	return false;
}

function pickPermissionOption(
	params: AcpRequestPermissionParams,
	allow: boolean,
): AcpRequestPermissionResult {
	const options = params.options ?? [];
	const choice = allow
		? options.find((o) => o.kind === "allow_once") ??
			options.find((o) => o.kind === "allow_always") ??
			options.find((o) => /^allow\b|^approve\b|^yes\b/i.test(o.name))
		: options.find((o) => o.kind === "reject_once") ??
			options.find((o) => o.kind === "reject_always") ??
			options.find((o) => /^reject\b|^deny\b|^no\b/i.test(o.name));
	return choice
		? { outcome: { outcome: "selected", optionId: choice.optionId } }
		: { outcome: { outcome: "cancelled" } };
}

function extractTierName(meta: AcpSessionMeta | undefined): string | undefined {
	const name = meta?.antigravity?.tier?.name;
	return typeof name === "string" && name.trim() ? name.trim() : undefined;
}

export function extractTurnUsage(update: Record<string, unknown>): AcpPromptUsage | undefined {
	const meta = isRecord(update._meta) ? update._meta : undefined;
	const agy = isRecord(meta?.antigravity) ? meta.antigravity : undefined;
	const raw = isRecord(agy?.turnUsage) ? agy.turnUsage : undefined;
	if (!raw) return undefined;
	const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
	const inputTokens = num(raw.inputTokens);
	const outputTokens = num(raw.outputTokens);
	const cachedReadTokens = num(raw.cachedReadTokens);
	const cachedWriteTokens = num(raw.cachedWriteTokens);
	const thoughtTokens = num(raw.thoughtTokens);
	const totalTokens = num(raw.totalTokens);
	if (
		inputTokens === undefined &&
		outputTokens === undefined &&
		cachedReadTokens === undefined &&
		totalTokens === undefined
	) {
		return undefined;
	}
	return { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens };
}

export function subtractTurnUsage(
	current: AcpPromptUsage,
	previous: AcpPromptUsage | undefined,
): AcpPromptUsage {
	if (!previous) return { ...current };
	const curPrompt = (current.inputTokens ?? 0) + (current.cachedReadTokens ?? 0) + (current.cachedWriteTokens ?? 0);
	const prevPrompt = (previous.inputTokens ?? 0) + (previous.cachedReadTokens ?? 0) + (previous.cachedWriteTokens ?? 0);
	// Treat a drop in cumulative totals (e.g. backend compaction or counter reset) as a fresh baseline.
	if (
		(current.totalTokens !== undefined && previous.totalTokens !== undefined && current.totalTokens < previous.totalTokens) ||
		curPrompt < prevPrompt
	) {
		return { ...current };
	}
	const diff = (a: number | undefined, b: number | undefined) => Math.max(0, (a ?? 0) - (b ?? 0));
	const hasThought = current.thoughtTokens !== undefined || previous.thoughtTokens !== undefined;
	return {
		inputTokens: diff(current.inputTokens, previous.inputTokens),
		outputTokens: diff(current.outputTokens, previous.outputTokens),
		cachedReadTokens: diff(current.cachedReadTokens, previous.cachedReadTokens),
		cachedWriteTokens: diff(current.cachedWriteTokens, previous.cachedWriteTokens),
		...(hasThought ? { thoughtTokens: diff(current.thoughtTokens, previous.thoughtTokens) } : {}),
		totalTokens: diff(current.totalTokens, previous.totalTokens),
	};
}

export function applyAcpUsage(
	output: AssistantMessage,
	usage: AcpPromptUsage | undefined,
	contextUsed: number | undefined,
	model?: Model<Api>,
	isPerStepDelta = false,
): void {
	if (!usage && (!contextUsed || contextUsed <= 0)) return;
	const rawInput = usage?.inputTokens ?? 0;
	const rawCacheRead = usage?.cachedReadTokens ?? 0;
	const rawCacheWrite = usage?.cachedWriteTokens ?? 0;
	const thought = usage?.thoughtTokens;
	const rawOut = usage?.outputTokens ?? 0;
	// AGY's outputTokens already includes thoughtTokens; guard against legacy splits.
	const outTokens = thought !== undefined ? Math.max(rawOut, thought) : rawOut;
	const rawPrompt = rawInput + rawCacheRead + rawCacheWrite;

	let input = rawInput;
	let cacheRead = rawCacheRead;
	let cacheWrite = rawCacheWrite;
	let occupancy: number;

	if (isPerStepDelta) {
		// Exact single-step delta from `_meta.antigravity.turnUsage`: preserve true input/cache split.
		occupancy =
			contextUsed && contextUsed > 0
				? contextUsed
				: (usage?.totalTokens ?? rawPrompt + outTokens);
	} else {
		// Fallback when an older/test ACP server reports only cumulative prompt usage without per-step turnUsage:
		// scale prompt buckets proportionally to occupancy so cache hit ratio is preserved instead of wiping input to 0.
		occupancy =
			contextUsed && contextUsed > 0
				? contextUsed
				: (usage?.totalTokens ?? rawPrompt + outTokens);
		const promptCap = Math.max(0, occupancy);
		if (rawPrompt > promptCap && rawPrompt > 0) {
			const scale = promptCap / rawPrompt;
			cacheRead = Math.round(rawCacheRead * scale);
			cacheWrite = Math.round(rawCacheWrite * scale);
			input = Math.max(0, promptCap - cacheRead - cacheWrite);
		}
	}

	output.usage = {
		input,
		output: outTokens,
		cacheRead,
		cacheWrite,
		...(thought !== undefined ? { reasoning: thought } : {}),
		totalTokens: occupancy,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	if (model) {
		calculateCost(model, output.usage);
	}
}

function mapStopReason(stopReason: string | undefined): AssistantMessage["stopReason"] {
	switch (stopReason) {
		case "max_tokens":
		case "max_turn_requests":
			return "length";
		case "cancelled":
			return "aborted";
		case "refusal":
			return "error";
		default:
			return "stop";
	}
}

const MODEL_UNAVAILABLE_RE =
	/model is unavailable for your|unavailable for your (?:account|license|plan|organization)|not available for your (?:account|license|plan|organization)|not enabled for your (?:organization|account|project)/i;

function normalizeQuotaMessage(message: string): string {
	const cleaned = message.replace(/\s+/g, " ").trim();
	if (/quota exceeded/i.test(cleaned)) return cleaned;
	if (
		/Usage Limit Reached|5-hour usage limit reached|reached your current quota|third-party quota reached|AI credits balance is too low|out of prepaid AI credits|INSUFFICIENT_G1_CREDITS_BALANCE|\busage limit\b/i.test(
			cleaned,
		)
	) {
		return `Antigravity quota exceeded: ${cleaned}`;
	}
	if (MODEL_UNAVAILABLE_RE.test(cleaned)) {
		return `Antigravity model unavailable: ${cleaned}`;
	}
	return cleaned;
}

function detectPromptFailure(result: AcpPromptResult, responseText: string): string | undefined {
	const rawErr =
		typeof result.error === "string"
			? result.error.trim()
			: isRecord(result.error) && typeof result.error.message === "string"
				? result.error.message.trim()
				: "";
	if (result.stopReason === "refusal") {
		return normalizeQuotaMessage(rawErr || responseText.trim() || "Antigravity refused the request.");
	}
	if (rawErr && !responseText.trim()) {
		return normalizeQuotaMessage(rawErr);
	}
	if ((result.usage?.totalTokens ?? 0) === 0) {
		const trimmed = responseText.trim();
		if (
			/^Usage Limit Reached\b[\s\S]*\bYou have reached your current quota/i.test(trimmed) ||
			MODEL_UNAVAILABLE_RE.test(trimmed)
		) {
			return normalizeQuotaMessage(trimmed);
		}
	}
	return undefined;
}

export function formatAgyNativeToolNote(toolObj: {
	name?: string;
	title?: string;
	status?: string;
}): string | undefined {
	const label = toolObj.title || toolObj.name;
	if (!label) return undefined;
	if (/update_steps/i.test(`${toolObj.name ?? ""} ${toolObj.title ?? ""}`)) return undefined;
	if (toolObj.status === "completed") return `\n▸ agy: ${label} ✓\n`;
	if (toolObj.status === "failed") return `\n▸ agy: ${label} ✗\n`;
	return undefined;
}

export class AgyAcpManager {
	readonly bridge = new PiMcpBridge();
	private readonly clientFactory: (options: AcpClientOptions) => AcpClient;
	private readonly verifyMcpPreload: boolean;
	private client?: AcpClient;
	private unsubscribeUpdates?: () => void;
	private readonly updateListeners = new Set<(n: AcpSessionUpdateNotification) => void>();
	private readonly bindings = new Map<string, AgySessionBinding>();
	private readonly activeTurns = new Map<string, ActiveTurnController>();
	private readonly activePings = new Map<string, { promise: Promise<void>; cancel: () => void }>();
	private readonly pingSessionIds = new Set<string>();
	private readonly ephemeralSessionIds = new Set<string>();
	private prewarmPromise?: Promise<void>;
	private warmed = false;
	private uiContext?: ExtensionContext;
	private onTurnComplete?: () => void;
	private onBindingSaved?: (record: PersistedAgyBinding) => void;

	constructor(options?: {
		clientFactory?: (opts: AcpClientOptions) => AcpClient;
		onTurnComplete?: () => void;
		onBindingSaved?: (record: PersistedAgyBinding) => void;
		verifyMcpPreload?: boolean;
	}) {
		this.clientFactory = options?.clientFactory ?? ((opts) => new AcpClient(opts));
		this.onTurnComplete = options?.onTurnComplete;
		this.onBindingSaved = options?.onBindingSaved;
		this.verifyMcpPreload = options?.verifyMcpPreload ?? true;
	}

	restoreBinding(
		record: PersistedAgyBinding,
		options?: { mustFork?: boolean; allowEndFork?: boolean; targetSessionId?: string },
	): void {
		if (!record.piSessionId || !record.acpSessionId || record.syncedCount <= 0) return;
		const mustFork = options?.mustFork === true;
		const allowEndFork = options?.allowEndFork === true;
		if (mustFork && !record.lastMessageId && !allowEndFork) return;
		const targetKey = options?.targetSessionId || (mustFork ? this.uiContext?.sessionManager.getSessionId() : undefined) || record.piSessionId;
		if (this.bindings.has(targetKey)) return;
		this.bindings.set(targetKey, {
			acpSessionId: record.acpSessionId,
			cwd: record.cwd,
			attached: false,
			syncedCount: record.syncedCount,
			prefixHash: record.prefixHash,
			systemHash: record.systemHash,
			toolsSignature: record.toolsSignature,
			configOptions: [],
			...(record.lastMessageId ? { lastMessageId: record.lastMessageId } : {}),
			...(mustFork ? { mustFork: true } : {}),
			...(allowEndFork ? { allowEndFork: true } : {}),
		});
	}

	setUiContext(ctx: ExtensionContext | undefined): void {
		this.uiContext = ctx;
	}

	getSnapshot(sessionKey?: string): AgyRuntimeSnapshot {
		const binding = sessionKey
			? this.bindings.get(sessionKey)
			: this.bindings.values().next().value;
		return {
			alive: this.client?.isAlive ?? false,
			binaryPath: this.client?.binaryPath,
			agentVersion: this.client?.agentInfo?.version,
			sessionId: binding?.acpSessionId,
			attached: binding?.attached ?? false,
			cwd: binding?.cwd,
			tierName: binding?.tierName,
			currentModel: binding?.currentModel,
			currentThought: binding?.currentThought,
			bridgedTools: binding?.route?.tools.length ?? 0,
			lastContextUsed: binding?.lastContextUsed,
			lastRequestAt: binding?.lastRequestAt,
			lastWarmAt: binding?.lastWarmAt,
			lastTurnOk: binding?.lastTurnOk,
		};
	}

	private async drainActivePing(sessionKey: string): Promise<void> {
		const ping = this.activePings.get(sessionKey);
		if (!ping) return;
		ping.cancel();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				ping.promise.catch(() => undefined),
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, PING_DRAIN_TIMEOUT_MS);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	private cancelAllActivePings(): void {
		for (const ping of this.activePings.values()) ping.cancel();
	}

	/**
	 * Sends a tiny cache-refresh prompt on an idle-but-attached ACP session while
	 * background subagents run, without touching Pi's transcript or `/tree` binding state.
	 */
	async pingSession(
		sessionKey: string,
		model: Model<Api>,
		signal?: AbortSignal,
	): Promise<AgyPingResult> {
		if (signal?.aborted) return { kind: "cancelled" };
		const client = this.client;
		const binding = this.bindings.get(sessionKey);
		if (this.activePings.has(sessionKey)) return { kind: "busy" };
		if (!client?.isAlive || !binding?.attached || this.activeTurns.has(sessionKey)) {
			return { kind: "terminal" };
		}
		const targetBase = stripEffortSuffix(model.id);
		if (binding.currentModel && stripEffortSuffix(binding.currentModel) !== targetBase) {
			return { kind: "terminal" };
		}

		const sessionId = binding.acpSessionId;
		const pingStartAt = Date.now();
		let cancelled = false;
		let timedOut = false;
		let forcedLocalAbort = false;
		let lastContextUsed: number | undefined;
		let latestTurnUsage: AcpPromptUsage | undefined;
		const rpcAbort = new AbortController();
		let cancelFallbackTimer: ReturnType<typeof setTimeout> | undefined;

		const unsub = this.onSessionUpdate((notification) => {
			if (notification.sessionId !== sessionId) return;
			const update = notification.update;
			if (update.sessionUpdate !== "usage_update") return;
			if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0) {
				lastContextUsed = update.used;
			}
			const tu = extractTurnUsage(update as Record<string, unknown>);
			if (tu) latestTurnUsage = tu;
		});

		const cancel = (fromTimeout = false) => {
			if (cancelled) return;
			cancelled = true;
			if (fromTimeout) timedOut = true;
			// Synchronously release local listeners and permission guard before waiting on server cancel.
			unsub();
			this.pingSessionIds.delete(sessionId);
			client.cancel(sessionId);
			cancelFallbackTimer = setTimeout(() => {
				forcedLocalAbort = true;
				rpcAbort.abort();
			}, PING_CANCEL_ABORT_MS);
			cancelFallbackTimer.unref?.();
		};
		const onAbort = () => cancel(false);
		signal?.addEventListener("abort", onAbort, { once: true });
		const timeoutTimer = setTimeout(() => cancel(true), PING_TIMEOUT_MS);
		timeoutTimer.unref?.();

		let resolveDone!: () => void;
		const donePromise = new Promise<void>((r) => {
			resolveDone = r;
		});
		const entry = { promise: donePromise, cancel: () => cancel(false) };
		this.activePings.set(sessionKey, entry);
		this.pingSessionIds.add(sessionId);

		try {
			const result = await client.prompt(
				sessionId,
				[{ type: "text", text: AGY_KEEPALIVE_PROMPT }],
				rpcAbort.signal,
			);
			if (timedOut) return { kind: "terminal" };
			if (cancelled || signal?.aborted) {
				return { kind: "cancelled" };
			}
			if (result.stopReason === "cancelled" || result.stopReason === "refusal" || Boolean(result.error)) {
				return { kind: "terminal" };
			}
			const scratch: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
			// Require per-step turnUsage so cumulative history can never mask a cold miss.
			if (!latestTurnUsage) {
				applyAcpUsage(scratch, result.usage, lastContextUsed, model, false);
				return { kind: "miss", usage: scratch.usage };
			}
			applyAcpUsage(scratch, latestTurnUsage, lastContextUsed, model, true);
			const usage: Usage = scratch.usage;
			const totalIn = usage.input + usage.cacheRead + usage.cacheWrite;
			const cacheHit = totalIn > 0 && usage.cacheRead >= totalIn * 0.5;
			if (lastContextUsed && lastContextUsed > 0 && binding.attached) {
				binding.lastContextUsed = lastContextUsed;
			}
			if (cacheHit && binding.attached) {
				binding.lastWarmAt = pingStartAt;
			}
			return cacheHit ? { kind: "hit", usage } : { kind: "miss", usage };
		} catch (err) {
			if (timedOut) return { kind: "terminal" };
			if (cancelled || signal?.aborted) return { kind: "cancelled" };
			const msg = err instanceof Error ? err.message : String(err);
			if (/quota|credit|usage limit|refus|auth|session not found/i.test(msg) || MODEL_UNAVAILABLE_RE.test(msg)) {
				return { kind: "terminal" };
			}
			return { kind: "transient" };
		} finally {
			clearTimeout(timeoutTimer);
			if (cancelFallbackTimer) clearTimeout(cancelFallbackTimer);
			unsub();
			signal?.removeEventListener("abort", onAbort);
			this.pingSessionIds.delete(sessionId);
			if (this.activePings.get(sessionKey) === entry) {
				this.activePings.delete(sessionKey);
			}
			// If the server never answered session/cancel before aborting, detach so the next real turn cannot overlap a live server ping.
			if (forcedLocalAbort && this.bindings.get(sessionKey) === binding) {
				binding.attached = false;
				binding.lastTurnOk = false;
				binding.route?.dispose();
				this.bindings.delete(sessionKey);
			}
			resolveDone();
		}
	}

	/**
	 * Runs a checkpoint summarization prompt directly on the warm attached ACP session
	 * so compaction reads from Google's KV cache instead of opening a cold ephemeral session.
	 * Always detaches and closes the old ACP session afterward so a failed or aborted
	 * checkpoint prompt can never leak into a later normal turn.
	 */
	async compactSession(
		sessionKey: string,
		model: Model<Api>,
		instruction: string,
		options?: {
			signal?: AbortSignal;
			timeoutMs?: number;
			validate?: (text: string) => string | undefined;
		},
	): Promise<AgyCompactResult> {
		if (options?.signal?.aborted) return { ok: false, reason: "aborted", aborted: true };
		await this.drainActivePing(sessionKey);
		if (options?.signal?.aborted) return { ok: false, reason: "aborted", aborted: true };

		const client = this.client;
		const binding = this.bindings.get(sessionKey);
		if (!client?.isAlive || !binding?.attached || !binding.lastTurnOk) {
			return { ok: false, reason: "no live AGY ACP session" };
		}
		if (this.activeTurns.has(sessionKey) || this.activePings.has(sessionKey)) {
			return { ok: false, reason: "AGY ACP session is busy" };
		}
		const targetBase = stripEffortSuffix(model.id);
		if (binding.currentModel && stripEffortSuffix(binding.currentModel) !== targetBase) {
			return { ok: false, reason: "active model differs from ACP session" };
		}
		const hardCap = agyHardCompactCeiling(model.id);
		if (binding.lastContextUsed !== undefined && binding.lastContextUsed >= hardCap - AGY_COMPACT_HARD_CAP_MARGIN) {
			return { ok: false, reason: "context already near AGY auto-compact ceiling" };
		}

		const sessionId = binding.acpSessionId;
		const timeoutMs = options?.timeoutMs ?? COMPACT_TIMEOUT_MS;
		let cancelled = false;
		let timedOut = false;
		let calledTools = false;
		let text = "";
		let lastContextUsed: number | undefined;
		let latestTurnUsage: AcpPromptUsage | undefined;
		const rpcAbort = new AbortController();
		let cancelFallbackTimer: ReturnType<typeof setTimeout> | undefined;

		const unsub = this.onSessionUpdate((notification) => {
			if (notification.sessionId !== sessionId) return;
			const update = notification.update;
			if (update.sessionUpdate === "agent_message_chunk") {
				const chunk =
					isRecord(update.content) && typeof update.content.text === "string"
						? update.content.text
						: "";
				text += chunk;
			} else if (update.sessionUpdate === "usage_update") {
				if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0) {
					lastContextUsed = update.used;
				}
				const tu = extractTurnUsage(update as Record<string, unknown>);
				if (tu) latestTurnUsage = tu;
			} else if (update.sessionUpdate === "tool_call") {
				calledTools = true;
			}
		});

		const cancel = (fromTimeout = false) => {
			if (cancelled) return;
			cancelled = true;
			if (fromTimeout) timedOut = true;
			unsub();
			client.cancel(sessionId);
			cancelFallbackTimer = setTimeout(() => {
				rpcAbort.abort();
			}, PING_CANCEL_ABORT_MS);
			cancelFallbackTimer.unref?.();
		};
		const onAbort = () => cancel(false);
		options?.signal?.addEventListener("abort", onAbort, { once: true });
		const timeoutTimer = setTimeout(() => cancel(true), timeoutMs);
		timeoutTimer.unref?.();

		let resolveDone!: () => void;
		const donePromise = new Promise<void>((r) => {
			resolveDone = r;
		});
		const entry = { promise: donePromise, cancel: () => cancel(false) };
		this.activePings.set(sessionKey, entry);
		this.pingSessionIds.add(sessionId);

		let succeeded = false;
		try {
			const result = await client.prompt(
				sessionId,
				[{ type: "text", text: instruction }],
				rpcAbort.signal,
			);
			if (timedOut) return { ok: false, reason: "compaction prompt timed out" };
			if (cancelled || options?.signal?.aborted) {
				return { ok: false, reason: "aborted", aborted: true };
			}
			if (calledTools) {
				return { ok: false, reason: "summary request attempted to call a tool" };
			}
			const failure = detectPromptFailure(result, text);
			if (failure) {
				return { ok: false, reason: failure };
			}
			if (result.stopReason === "cancelled") {
				return { ok: false, reason: "summary request was cancelled" };
			}
			if (result.stopReason === "max_tokens" || result.stopReason === "max_turn_requests") {
				return { ok: false, reason: `summary request ended with ${result.stopReason}` };
			}
			const trimmed = text.trim();
			if (!trimmed) {
				return { ok: false, reason: "summary reply was empty" };
			}
			const invalidReason = options?.validate?.(trimmed);
			if (invalidReason) {
				return { ok: false, reason: invalidReason };
			}

			const scratch: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
			applyAcpUsage(
				scratch,
				latestTurnUsage ?? result.usage,
				lastContextUsed,
				model,
				Boolean(latestTurnUsage),
			);
			succeeded = true;
			return { ok: true, text: trimmed, usage: scratch.usage, acpSessionId: sessionId };
		} catch (err) {
			if (timedOut) return { ok: false, reason: "compaction prompt timed out" };
			if (cancelled || options?.signal?.aborted) {
				return { ok: false, reason: "aborted", aborted: true };
			}
			return { ok: false, reason: err instanceof Error ? err.message : String(err) };
		} finally {
			clearTimeout(timeoutTimer);
			if (cancelFallbackTimer) clearTimeout(cancelFallbackTimer);
			unsub();
			options?.signal?.removeEventListener("abort", onAbort);
			this.pingSessionIds.delete(sessionId);
			if (this.activePings.get(sessionKey) === entry) {
				this.activePings.delete(sessionKey);
			}
			if (this.bindings.get(sessionKey) === binding) {
				binding.attached = false;
				binding.lastTurnOk = false;
				binding.route?.dispose();
				binding.route = undefined;
				if (binding.lastMessageId) {
					binding.mustFork = true;
					// Persist mustFork when compaction did not complete so abort -> exit -> `pi -c` forks cleanly before the aborted prompt.
					if (!succeeded) {
						this.onBindingSaved?.({
							piSessionId: sessionKey,
							acpSessionId: binding.acpSessionId,
							cwd: binding.cwd,
							syncedCount: binding.syncedCount,
							prefixHash: binding.prefixHash,
							systemHash: binding.systemHash,
							toolsSignature: binding.toolsSignature,
							lastMessageId: binding.lastMessageId,
							mustFork: true,
						});
					}
				} else {
					this.bindings.delete(sessionKey);
				}
			}
			void client.closeSession(sessionId);
			resolveDone();
		}
	}

	cancelActiveTurn(sessionKey: string, reason?: string): void {
		const turn = this.activeTurns.get(sessionKey);
		if (!turn) return;
		this.activeTurns.delete(sessionKey);
		turn.cancel(reason);
	}

	async resetSession(sessionKey?: string): Promise<void> {
		if (!sessionKey) {
			this.cancelAllActivePings();
			this.cancelAllActiveTurns("Antigravity session reset");
			const prev = [...this.bindings.values()];
			this.bindings.clear();
			for (const b of prev) {
				b.route?.dispose();
				if (b.attached) await this.client?.closeSession(b.acpSessionId);
			}
			return;
		}
		await this.drainActivePing(sessionKey);
		this.cancelActiveTurn(sessionKey, "Antigravity session reset");
		const binding = this.bindings.get(sessionKey);
		this.bindings.delete(sessionKey);
		if (binding) {
			binding.route?.dispose();
			if (binding.attached && this.client?.isAlive) {
				await this.client.closeSession(binding.acpSessionId);
			}
		}
	}

	async prewarm(cwd: string): Promise<void> {
		if (this.warmed && this.client?.isAlive && this.bridge.isRunning) return;
		if (this.prewarmPromise) return this.prewarmPromise;
		this.prewarmPromise = (async () => {
			try {
				const [, client] = await Promise.all([this.bridge.start(), this.ensureClient(cwd)]);
				if (this.bindings.size > 0 || this.activeTurns.size > 0) {
					if (this.client === client) this.warmed = true;
					return;
				}
				const warm = await client.newSession({ cwd, mcpServers: [] });
				await client.closeSession(warm.sessionId);
				if (this.client === client) this.warmed = true;
			} catch {
				// Best-effort background warmup; real turns surface errors cleanly.
			}
		})().finally(() => {
			this.prewarmPromise = undefined;
		});
		return this.prewarmPromise;
	}

	async shutdown(): Promise<void> {
		this.warmed = false;
		this.prewarmPromise = undefined;
		this.cancelAllActivePings();
		this.cancelAllActiveTurns("Antigravity shutdown");
		const prev = [...this.bindings.values()];
		this.bindings.clear();
		this.ephemeralSessionIds.clear();
		this.pingSessionIds.clear();
		for (const b of prev) b.route?.dispose();
		this.unsubscribeUpdates?.();
		this.unsubscribeUpdates = undefined;
		const client = this.client;
		this.client = undefined;
		if (client) {
			if (client.isAlive) {
				for (const b of prev) {
					if (b.attached) await client.closeSession(b.acpSessionId);
				}
			}
			await client.stop();
		}
		await this.bridge.stop();
	}

	streamSimple(
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream {
		const stream = createAssistantMessageEventStream();
		void this.runStream(stream, model, context, options);
		return stream;
	}

	private cancelAllActiveTurns(reason?: string): void {
		const turns = [...this.activeTurns.values()];
		this.activeTurns.clear();
		for (const turn of turns) turn.cancel(reason);
	}

	private onSessionUpdate(handler: (n: AcpSessionUpdateNotification) => void): () => void {
		this.updateListeners.add(handler);
		return () => {
			this.updateListeners.delete(handler);
		};
	}

	private async ensureClient(cwd: string, signal?: AbortSignal): Promise<AcpClient> {
		if (this.client?.isAlive) return this.client;
		this.unsubscribeUpdates?.();
		for (const b of this.bindings.values()) b.attached = false;

		const client = this.clientFactory({
			cwd,
			onExit: () => {
				if (this.client === client) {
					this.warmed = false;
					for (const b of this.bindings.values()) b.attached = false;
					this.ephemeralSessionIds.clear();
					this.pingSessionIds.clear();
					this.cancelAllActivePings();
					this.cancelAllActiveTurns("Antigravity ACP process exited");
				}
			},
		});

		client.setPermissionHandler((params) => this.handlePermission(params));
		client.setElicitationHandler((params) => this.handleElicitation(params));
		this.unsubscribeUpdates = client.onSessionUpdate((notification) => {
			this.absorbGlobalUpdate(notification);
			for (const listener of this.updateListeners) listener(notification);
		});

		this.client = client;
		await client.start(signal);
		return client;
	}

	private absorbGlobalUpdate(notification: AcpSessionUpdateNotification): void {
		const update = notification.update;
		if (update.sessionUpdate !== "config_option_update" || !Array.isArray(update.configOptions)) {
			return;
		}
		for (const binding of this.bindings.values()) {
			if (binding.acpSessionId === notification.sessionId) {
				this.ingestConfigOptions(binding, update.configOptions as AcpConfigOption[]);
			}
		}
	}

	private async handlePermission(
		params: AcpRequestPermissionParams,
	): Promise<AcpRequestPermissionResult> {
		if (this.ephemeralSessionIds.has(params.sessionId) || this.pingSessionIds.has(params.sessionId)) {
			return pickPermissionOption(params, false);
		}
		if (isInternalPiMcpCall(params.toolCall)) {
			return pickPermissionOption(params, true);
		}
		const ctx = this.uiContext;
		if (!ctx?.hasUI) {
			return pickPermissionOption(params, false);
		}
		const label = params.toolCall?.title || params.toolCall?.name || "AGY native tool";
		try {
			const choice = await ctx.ui.select(
				`AGY requested native tool "${label}" (Pi has its own bridged tools). Allow?`,
				["Deny (prefer Pi tool)", "Allow once"],
			);
			return pickPermissionOption(params, choice === "Allow once");
		} catch {
			return pickPermissionOption(params, false);
		}
	}

	private async handleElicitation(params: AcpElicitationParams): Promise<AcpElicitationResult> {
		if (
			params.sessionId &&
			(this.ephemeralSessionIds.has(params.sessionId) || this.pingSessionIds.has(params.sessionId))
		) {
			return { action: "cancel" };
		}
		const ctx = this.uiContext;
		const props = params.requestedSchema?.properties;
		if (!ctx?.hasUI || !props) return { action: "cancel" };
		const content: Record<string, unknown> = {};
		try {
			for (const [key, field] of Object.entries(props)) {
				if (key.endsWith("_other")) continue;
				const prompt = field.title || field.description || params.message || key;
				if (Array.isArray(field.oneOf) && field.oneOf.length > 0) {
					const labels = field.oneOf.map((o) => o.title || o.const || "");
					const picked = await ctx.ui.select(prompt, labels);
					if (!picked) return { action: "cancel" };
					const idx = labels.indexOf(picked);
					content[key] = field.oneOf[idx]?.const ?? picked;
				} else {
					const answer = await ctx.ui.input(prompt);
					if (answer === undefined) return { action: "cancel" };
					content[key] = answer;
				}
			}
			return { action: "accept", content };
		} catch {
			return { action: "cancel" };
		}
	}

	private ingestConfigOptions(binding: AgySessionBinding, options: AcpConfigOption[]): void {
		binding.configOptions = options;
		const modelOpt = options.find((o) => o.id === "model" || o.category === "model");
		if (typeof modelOpt?.currentValue === "string") binding.currentModel = modelOpt.currentValue;
		const thoughtOpt = options.find((o) => o.id === "thought_level" || o.category === "thought_level");
		binding.currentThought =
			typeof thoughtOpt?.currentValue === "string" ? thoughtOpt.currentValue : undefined;
	}

	private async syncModelAndEffort(
		client: AcpClient,
		binding: AgySessionBinding,
		modelId: string,
		reasoning: string | undefined,
		signal?: AbortSignal,
	): Promise<void> {
		const modelOpt = binding.configOptions.find((o) => o.id === "model" || o.category === "model");
		const modelChoices = flattenConfigChoices(modelOpt).map((c) => c.value);
		const baseId = stripEffortSuffix(modelId);

		if (modelOpt && modelChoices.length > 0) {
			const target = modelChoices.includes(modelId)
				? modelId
				: modelChoices.includes(baseId)
					? baseId
					: undefined;
			if (target && target !== binding.currentModel) {
				const res = await client.setConfigOption(binding.acpSessionId, modelOpt.id, target, signal);
				if (res.configOptions?.length) this.ingestConfigOptions(binding, res.configOptions);
				binding.currentModel = target;
			}

			const thoughtOpt = binding.configOptions.find(
				(o) => o.id === "thought_level" || o.category === "thought_level",
			);
			const thoughtValues = flattenConfigChoices(thoughtOpt).map((c) => c.value);
			const mapped = mapThinkingLevelToAcp(reasoning, thoughtValues);
			if (thoughtOpt && mapped && mapped !== binding.currentThought) {
				const res = await client.setConfigOption(binding.acpSessionId, thoughtOpt.id, mapped, signal);
				if (res.configOptions?.length) this.ingestConfigOptions(binding, res.configOptions);
				binding.currentThought = mapped;
			}
			return;
		}

		const target = reasoning ? `${baseId}-${reasoning}` : modelId;
		if (target !== binding.currentModel) {
			try {
				await client.setModel(binding.acpSessionId, target, signal);
				binding.currentModel = target;
			} catch {}
		}
	}

	private async runStream(
		stream: AssistantMessageEventStream,
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): Promise<void> {
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};

		let activeBlock:
			| { kind: "thinking"; index: number; block: ThinkingContent }
			| { kind: "text"; index: number; block: TextContent }
			| undefined;
		let finished = false;
		let onAbort: (() => void) | undefined;
		let resolveWait: (() => void) | undefined;

		const closeActiveBlock = () => {
			if (!activeBlock) return;
			if (activeBlock.kind === "thinking") {
				stream.push({
					type: "thinking_end",
					contentIndex: activeBlock.index,
					content: activeBlock.block.thinking,
					partial: output,
				});
			} else {
				stream.push({
					type: "text_end",
					contentIndex: activeBlock.index,
					content: activeBlock.block.text,
					partial: output,
				});
			}
			activeBlock = undefined;
		};

		const appendThinking = (delta: string) => {
			if (!delta || finished) return;
			if (activeBlock && activeBlock.kind !== "thinking") closeActiveBlock();
			if (!activeBlock) {
				const block: ThinkingContent = { type: "thinking", thinking: "" };
				output.content.push(block);
				activeBlock = { kind: "thinking", index: output.content.length - 1, block };
				stream.push({ type: "thinking_start", contentIndex: activeBlock.index, partial: output });
			}
			if (activeBlock.kind === "thinking") {
				activeBlock.block.thinking += delta;
				stream.push({
					type: "thinking_delta",
					contentIndex: activeBlock.index,
					delta,
					partial: output,
				});
			}
		};

		const appendText = (delta: string) => {
			if (!delta || finished) return;
			if (activeBlock && activeBlock.kind !== "text") closeActiveBlock();
			if (!activeBlock) {
				const block: TextContent = { type: "text", text: "" };
				output.content.push(block);
				activeBlock = { kind: "text", index: output.content.length - 1, block };
				stream.push({ type: "text_start", contentIndex: activeBlock.index, partial: output });
			}
			if (activeBlock.kind === "text") {
				activeBlock.block.text += delta;
				stream.push({
					type: "text_delta",
					contentIndex: activeBlock.index,
					delta,
					partial: output,
				});
			}
		};

		const finishToolCalls = (turn: ActiveTurnController, calls: IncomingPiToolCall[]) => {
			if (finished) return;
			finished = true;
			closeActiveBlock();
			turn.detachSink();

			for (const call of calls) {
				const block: ToolCall = {
					type: "toolCall",
					id: call.id,
					name: call.name,
					arguments: call.arguments,
				};
				output.content.push(block);
				const contentIndex = output.content.length - 1;
				stream.push({ type: "toolcall_start", contentIndex, partial: output });
				stream.push({
					type: "toolcall_delta",
					contentIndex,
					delta: JSON.stringify(call.arguments),
					partial: output,
				});
				stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
			}

			const step = turn.consumeStepUsage();
			applyAcpUsage(output, step.usage, step.contextUsed, model, step.isPerStepDelta);

			output.stopReason = "toolUse";
			stream.push({ type: "done", reason: "toolUse", message: output });
			stream.end();
			resolveWait?.();
		};

		const finishDone = (
			turn: ActiveTurnController | undefined,
			result: AcpPromptResult,
			contextUsed: number | undefined,
			syncCommit?: (finalMsg: AssistantMessage) => void,
		) => {
			if (finished) return;
			finished = true;
			closeActiveBlock();
			const joinedText = output.content
				.filter((b): b is TextContent => b.type === "text")
				.map((b) => b.text)
				.join("");
			const failure = detectPromptFailure(result, joinedText);
			if (turn) {
				const step = turn.consumeStepUsage(result.usage);
				applyAcpUsage(output, step.usage, step.contextUsed ?? contextUsed, model, step.isPerStepDelta);
			} else {
				applyAcpUsage(output, result.usage, contextUsed, model, false);
			}

			if (failure) {
				output.stopReason = "error";
				output.errorMessage = redactSecrets(failure);
				stream.push({ type: "error", reason: "error", error: output });
				stream.end();
				resolveWait?.();
				return;
			}

			output.stopReason = mapStopReason(result.stopReason);
			if (output.stopReason === "aborted") {
				stream.push({ type: "error", reason: "aborted", error: output });
			} else {
				syncCommit?.(output);
				stream.push({
					type: "done",
					reason: output.stopReason === "length" ? "length" : "stop",
					message: output,
				});
				this.onTurnComplete?.();
			}
			stream.end();
			resolveWait?.();
		};

		const finishError = (err: Error, aborted: boolean) => {
			if (finished) return;
			finished = true;
			closeActiveBlock();
			output.stopReason = aborted ? "aborted" : "error";
			output.errorMessage = redactSecrets(aborted ? err.message : normalizeQuotaMessage(err.message));
			stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: output });
			stream.end();
			resolveWait?.();
		};

		let unownedEphemeral: { client: AcpClient; sessionId: string } | undefined;

		try {
			const allMessages = context.messages ?? [];
			const visible = withoutInitialSystemMessage(allMessages);
			const piTools: Tool[] = getCurrentTools(allMessages);
			const piSystemPrompt = getCurrentSystemPrompt(allMessages);
			const sessionKey = options?.sessionId || "__default__";
			const isEphemeral =
				options?.cacheRetention === "none" || piTools.length === 0 || !options?.sessionId;
			if (!isEphemeral) {
				await this.drainActivePing(sessionKey);
			}
			const existingTurn = isEphemeral ? undefined : this.activeTurns.get(sessionKey);

			if (existingTurn) {
				const { matched, steers } = collectPendingToolTurn(visible, existingTurn.suspendedIds);
				if (matched.length > 0) {
					stream.push({ type: "start", partial: output });
					const wait = new Promise<void>((r) => {
						resolveWait = r;
					});

					const sink: ActiveTurnSink = {
						onThinking: appendThinking,
						onText: appendText,
						onToolBatch: (calls) => finishToolCalls(existingTurn, calls),
						onPromptDone: (res, used, msgId) => {
							const binding = this.bindings.get(sessionKey);
							finishDone(existingTurn, res, used, (finalMsg) => {
								if (binding) {
									const nextTranscript = [...visible, finalMsg];
									binding.syncedCount = nextTranscript.length;
									binding.prefixHash = hashPrefix(nextTranscript, nextTranscript.length);
									binding.lastMessageId = msgId;
									binding.lastWarmAt = binding.lastRequestAt ?? Date.now();
									binding.lastTurnOk = true;
									this.onBindingSaved?.({
										piSessionId: sessionKey,
										acpSessionId: binding.acpSessionId,
										cwd: binding.cwd,
										syncedCount: binding.syncedCount,
										prefixHash: binding.prefixHash,
										systemHash: binding.systemHash,
										toolsSignature: binding.toolsSignature,
										...(binding.lastMessageId ? { lastMessageId: binding.lastMessageId } : {}),
									});
								}
							});
						},
						onPromptError: (err, aborted) => finishError(err, aborted),
					};

					if (options?.signal) {
						onAbort = () => {
							this.cancelActiveTurn(sessionKey, "Antigravity ACP request aborted");
							finishError(new Error("Antigravity ACP request aborted"), true);
						};
						if (options.signal.aborted) {
							onAbort();
							return;
						}
						options.signal.addEventListener("abort", onAbort, { once: true });
					}

					const steerAddendum = steers.length > 0 ? formatSteerAddendum(steers) : undefined;
					// Attach sink before resolving MCP calls so no output chunks arrive unattached.
					const liveBinding = this.bindings.get(sessionKey);
					if (liveBinding) {
						liveBinding.lastRequestAt = Date.now();
						liveBinding.lastTurnOk = false;
					}
					existingTurn.attachSink(sink);
					for (let i = 0; i < matched.length; i++) {
						const msg = matched[i]!;
						const mcpResult = toolResultToMcp(msg);
						if (steerAddendum && i === matched.length - 1) {
							mcpResult.content.push({ type: "text", text: steerAddendum.text });
							for (const img of steerAddendum.images) {
								mcpResult.content.push({ type: "image", data: img.data, mimeType: img.mimeType });
							}
						}
						existingTurn.suspendedIds.delete(msg.toolCallId);
						existingTurn.route?.resolveCall(msg.toolCallId, mcpResult);
					}
					await wait;
					return;
				}
				this.cancelActiveTurn(sessionKey, "Superseded by new turn");
			}

			const trailingToolResults = collectTrailingToolResults(visible);
			const trailingUserStart = findTrailingUserRunStart(visible);
			const hasDetachedToolResults = trailingUserStart < 0 && trailingToolResults.length > 0;
			if (trailingUserStart < 0 && !hasDetachedToolResults) {
				throw new Error("Antigravity ACP requires a user message or tool result.");
			}

			const cwd = this.uiContext?.cwd || process.cwd();
			const toolsSignature = piTools
				.map((t) => t.name)
				.sort()
				.join(",");

			let client: AcpClient;
			if (piTools.length > 0 && !isEphemeral) {
				[, client] = await Promise.all([
					this.bridge.start(),
					this.ensureClient(cwd, options?.signal),
				]);
			} else {
				client = await this.ensureClient(cwd, options?.signal);
			}
			const effectivePiPrompt = isEphemeral
				? piSystemPrompt
				: extractDeduplicatedPiPrompt(allMessages, piSystemPrompt, cwd);
			const systemAppend = isEphemeral
				? buildEphemeralSystemAppend(effectivePiPrompt)
				: buildOptionBSystemAppend(effectivePiPrompt, piTools);
			const systemHash = hashText(systemAppend);

			let binding: AgySessionBinding | undefined;
			let isFresh = true;

			const attachExistingSession = async (
				prev: AgySessionBinding,
				mode: "fork" | "resume",
			): Promise<AgySessionBinding | undefined> => {
				let createdRoute: McpBridgeRoute | undefined;
				try {
					const route =
						prev.route ?? (piTools.length > 0 ? this.bridge.createRoute(piTools, options?.sessionId) : undefined);
					if (!prev.route && route) createdRoute = route;
					const mcpServers =
						route && client.supportsHttpMcp
							? [route.toAcpMcpServer()].filter((s): s is NonNullable<typeof s> => s !== undefined)
							: [];
					// AGY persists systemPrompt.append from session/new and stacks a duplicate copy if resent on resume/fork.
					const meta: Record<string, unknown> = {};
					if (mode === "fork" && prev.lastMessageId) {
						meta.jetbrains = { air: { fork: { messageId: prev.lastMessageId } } };
					}
					const params = {
						sessionId: prev.acpSessionId,
						cwd,
						mcpServers,
						...(Object.keys(meta).length > 0 ? { _meta: meta as any } : {}),
					};
					const state =
						mode === "fork"
							? await client.forkSession(params, options?.signal)
							: await client.resumeSession(params, options?.signal);
					if (mode === "fork") {
						prev.acpSessionId = state.sessionId;
						prev.mustFork = false;
						prev.allowEndFork = false;
					}
					prev.route = route;
					prev.attached = true;
					prev.systemHash = systemHash;
					prev.tierName = extractTierName(state._meta) ?? prev.tierName;
					if (state.configOptions?.length) {
						this.ingestConfigOptions(prev, state.configOptions);
					}
					return prev;
				} catch {
					createdRoute?.dispose();
					prev.route?.dispose();
					this.bindings.delete(sessionKey);
					return undefined;
				}
			};

			if (!isEphemeral) {
				const prev = this.bindings.get(sessionKey);
				const prefixStillMatches =
					prev !== undefined &&
					prev.cwd === cwd &&
					prev.toolsSignature === toolsSignature &&
					prev.syncedCount > 0 &&
					visible.length > prev.syncedCount &&
					hashPrefix(visible, prev.syncedCount) === prev.prefixHash;

				if (prefixStillMatches) {
					if (prev.attached) {
						prev.systemHash = systemHash;
						binding = prev;
						isFresh = false;
					} else if (prev.mustFork && (prev.lastMessageId || prev.allowEndFork) && client.supportsFork) {
						binding = await attachExistingSession(prev, "fork");
						if (binding) isFresh = false;
					} else if (!prev.mustFork && client.supportsResume) {
						binding = await attachExistingSession(prev, "resume");
						if (binding) isFresh = false;
					} else {
						prev.route?.dispose();
						this.bindings.delete(sessionKey);
					}
				} else if (prev) {
					prev.route?.dispose();
					this.bindings.delete(sessionKey);
					if (prev.attached) await client.closeSession(prev.acpSessionId);
				}
			}

			const openFreshSession = async (): Promise<AgySessionBinding> => {
				const route = !isEphemeral && piTools.length > 0 ? this.bridge.createRoute(piTools, options?.sessionId) : undefined;
				const mcpServers =
					route && client.supportsHttpMcp
						? [route.toAcpMcpServer()].filter((s): s is NonNullable<typeof s> => s !== undefined)
						: [];

				const meta: Record<string, unknown> = {};
				if (systemAppend && client.supportsSystemPromptAppend) {
					meta.systemPrompt = { append: systemAppend };
				}

				try {
					const created = await client.newSession(
						{
							cwd,
							mcpServers,
							...(Object.keys(meta).length > 0 ? { _meta: { antigravity: meta } } : {}),
						},
						options?.signal,
					);

					const opened: AgySessionBinding = {
						acpSessionId: created.sessionId,
						cwd,
						attached: true,
						syncedCount: 0,
						prefixHash: "",
						systemHash,
						toolsSignature,
						configOptions: created.configOptions ?? [],
						route,
						tierName: extractTierName(created._meta),
					};
					this.ingestConfigOptions(opened, opened.configOptions);
					return opened;
				} catch (err) {
					route?.dispose();
					throw err;
				}
			};

			const ensureMcpPreloaded = async (
				candidate: AgySessionBinding,
			): Promise<{ binding: AgySessionBinding; replaced: boolean }> => {
				if (
					isEphemeral ||
					!this.verifyMcpPreload ||
					!candidate.route ||
					!client.supportsHttpMcp ||
					candidate.route.toolsListed ||
					(await candidate.route.waitForToolsListed(MCP_PRELOAD_WAIT_MS, options?.signal))
				) {
					return { binding: candidate, replaced: false };
				}
				if (options?.signal?.aborted) {
					throw new Error("Antigravity ACP request aborted");
				}
				candidate.route.dispose();
				if (this.bindings.get(sessionKey) === candidate) this.bindings.delete(sessionKey);
				await client.closeSession(candidate.acpSessionId);
				const retried = await openFreshSession();
				if (
					retried.route &&
					!(await retried.route.waitForToolsListed(MCP_PRELOAD_RETRY_WAIT_MS, options?.signal))
				) {
					retried.route.dispose();
					await client.closeSession(retried.acpSessionId);
					if (options?.signal?.aborted) {
						throw new Error("Antigravity ACP request aborted");
					}
					throw new Error("Antigravity ACP did not load Pi MCP tools (tools/list never received).");
				}
				return { binding: retried, replaced: true };
			};

			if (!binding) {
				const opened = await ensureMcpPreloaded(await openFreshSession());
				binding = opened.binding;
				if (!isEphemeral) {
					this.bindings.set(sessionKey, binding);
				} else {
					this.ephemeralSessionIds.add(binding.acpSessionId);
					unownedEphemeral = { client, sessionId: binding.acpSessionId };
				}
			} else {
				const checked = await ensureMcpPreloaded(binding);
				if (checked.replaced) {
					binding = checked.binding;
					this.bindings.set(sessionKey, binding);
					isFresh = true;
				}
			}

			await this.syncModelAndEffort(client, binding, model.id, options?.reasoning, options?.signal);

			const promptBlocks: AcpPromptBlock[] = [];
			if (isFresh && systemAppend && !client.supportsSystemPromptAppend) {
				promptBlocks.push({
					type: "text",
					text: `<session_instructions>\n${systemAppend}\n</session_instructions>`,
				});
			}

			if (hasDetachedToolResults) {
				if (isFresh) {
					const before = visible.length - trailingToolResults.length;
					if (before > 0) {
						const handoff = buildPriorContextHandoff(visible, before);
						if (handoff) promptBlocks.push({ type: "text", text: handoff });
					}
				}
				promptBlocks.push(
					...formatDetachedToolResults(trailingToolResults, client.supportsImagePrompt),
				);
			} else if (isFresh) {
				if (trailingUserStart > 0) {
					const handoff = buildPriorContextHandoff(visible, trailingUserStart);
					if (handoff) promptBlocks.push({ type: "text", text: handoff });
				}
				for (let i = trailingUserStart; i < visible.length; i++) {
					promptBlocks.push(...userMessageToPromptBlocks(visible[i]!, client.supportsImagePrompt));
				}
			} else {
				if (trailingUserStart > binding.syncedCount) {
					const delta = buildInterveningContextDelta(
						visible.slice(binding.syncedCount, trailingUserStart),
					);
					if (delta) promptBlocks.push({ type: "text", text: delta });
				}
				const userStart = Math.max(binding.syncedCount, trailingUserStart);
				for (let i = userStart; i < visible.length; i++) {
					if (visible[i]!.role === "user") {
						promptBlocks.push(...userMessageToPromptBlocks(visible[i]!, client.supportsImagePrompt));
					}
				}
			}

			if (promptBlocks.length === 0) {
				promptBlocks.push({ type: "text", text: "" });
			}

			const payload = { sessionId: binding.acpSessionId, model: model.id, prompt: promptBlocks };
			const replaced = await options?.onPayload?.(payload, model);
			const outboundPrompt =
				isRecord(replaced) && Array.isArray(replaced.prompt)
					? (replaced.prompt as AcpPromptBlock[])
					: promptBlocks;

			stream.push({ type: "start", partial: output });

			const sessionId = binding.acpSessionId;
			const route = binding.route;
			const suspendedIds = new Set<string>();
			let currentSink: ActiveTurnSink | undefined;
			let queuedCalls: IncomingPiToolCall[] = [];
			let batchTimer: ReturnType<typeof setTimeout> | undefined;
			let batchFirstAt = 0;
			let lastContextUsed: number | undefined;
			let lastMessageId: string | undefined;
			let latestTurnUsage: AcpPromptUsage | undefined;
			let emittedTurnUsage: AcpPromptUsage | undefined;
			let completedResult: AcpPromptResult | undefined;
			let completedError: { error: Error; aborted: boolean } | undefined;
			let cancelled = false;
			let cleaned = false;

			const flushBatch = () => {
				if (batchTimer) {
					clearTimeout(batchTimer);
					batchTimer = undefined;
				}
				batchFirstAt = 0;
				if (queuedCalls.length === 0 || !currentSink) return;
				const batch = queuedCalls;
				queuedCalls = [];
				currentSink.onToolBatch(batch);
			};

			const scheduleBatchFlush = () => {
				const now = Date.now();
				if (batchFirstAt === 0) batchFirstAt = now;
				const elapsed = now - batchFirstAt;
				const remaining = Math.max(0, TOOL_BATCH_MAX_WAIT_MS - elapsed);
				if (remaining === 0) {
					flushBatch();
					return;
				}
				if (batchTimer) clearTimeout(batchTimer);
				batchTimer = setTimeout(flushBatch, Math.min(TOOL_BATCH_COALESCE_MS, remaining));
				batchTimer.unref?.();
			};

			const cleanup = () => {
				if (cleaned) return;
				cleaned = true;
				if (batchTimer) {
					clearTimeout(batchTimer);
					batchTimer = undefined;
				}
				batchFirstAt = 0;
				queuedCalls = [];
				unsubUpdates();
				route?.setCallHandler(undefined);
				if (this.activeTurns.get(sessionKey) === controller) {
					this.activeTurns.delete(sessionKey);
				}
				if (isEphemeral) {
					this.ephemeralSessionIds.delete(sessionId);
					void client.closeSession(sessionId);
				}
			};

			const controller: ActiveTurnController = {
				sessionId,
				key: sessionKey,
				route,
				suspendedIds,
				attachSink: (sink) => {
					currentSink = sink;
					if (queuedCalls.length > 0) {
						flushBatch();
					} else if (completedResult) {
						const res = completedResult;
						completedResult = undefined;
						sink.onPromptDone(res, lastContextUsed, lastMessageId);
					} else if (completedError) {
						const err = completedError;
						completedError = undefined;
						sink.onPromptError(err.error, err.aborted);
					}
				},
				detachSink: () => {
					currentSink = undefined;
				},
				consumeStepUsage: (finalUsage?: AcpPromptUsage) => {
					const cumulative = finalUsage ?? latestTurnUsage;
					const contextUsed = lastContextUsed ?? (cumulative ? binding?.lastContextUsed : undefined);
					if (cumulative && (latestTurnUsage !== undefined || emittedTurnUsage !== undefined)) {
						const delta = subtractTurnUsage(cumulative, emittedTurnUsage);
						emittedTurnUsage = cumulative;
						return { usage: delta, contextUsed, isPerStepDelta: true };
					}
					if (cumulative) {
						emittedTurnUsage = cumulative;
						return { usage: cumulative, contextUsed, isPerStepDelta: false };
					}
					return { usage: undefined, contextUsed, isPerStepDelta: false };
				},
				cancel: (reason?: string) => {
					cancelled = true;
					const msg = reason || "Antigravity ACP turn cancelled";
					for (const id of suspendedIds) {
						route?.resolveCall(id, { content: [{ type: "text", text: msg }], isError: true });
					}
					suspendedIds.clear();
					for (const call of queuedCalls) {
						route?.resolveCall(call.id, { content: [{ type: "text", text: msg }], isError: true });
					}
					queuedCalls = [];
					client.cancel(sessionId);
					cleanup();
				},
			};

			const unsubUpdates = this.onSessionUpdate((notification) => {
				if (notification.sessionId !== sessionId) return;
				const update = notification.update;
				switch (update.sessionUpdate) {
					case "agent_thought_chunk": {
						if (typeof update.messageId === "string" && update.messageId.trim()) {
							lastMessageId = update.messageId.trim();
						}
						const text =
							isRecord(update.content) && typeof update.content.text === "string"
								? update.content.text
								: "";
						currentSink?.onThinking(text);
						break;
					}
					case "agent_message_chunk": {
						if (typeof update.messageId === "string" && update.messageId.trim()) {
							lastMessageId = update.messageId.trim();
						}
						const text =
							isRecord(update.content) && typeof update.content.text === "string"
								? update.content.text
								: "";
						currentSink?.onText(text);
						break;
					}
					case "usage_update": {
						if (typeof update.used === "number" && Number.isFinite(update.used) && update.used > 0) {
							lastContextUsed = update.used;
							if (!isEphemeral && binding) binding.lastContextUsed = update.used;
						}
						const turnUsage = extractTurnUsage(update as Record<string, unknown>);
						if (turnUsage) {
							latestTurnUsage = turnUsage;
						}
						break;
					}
					case "tool_call":
					case "tool_call_update": {
						const toolObj = update as {
							name?: string;
							title?: string;
							status?: string;
							args?: unknown;
							rawInput?: unknown;
							locations?: Array<{ path?: string }>;
						};
						if (isInternalPiMcpCall(toolObj)) break;
						const note = formatAgyNativeToolNote(toolObj);
						if (note) currentSink?.onThinking(note);
						break;
					}
					default:
						break;
				}
			});

			if (!isEphemeral && route) {
				route.setCallHandler((call) => {
					if (call.name === POLL_TOOL_NAME) return;
					if (cancelled) {
						route.resolveCall(call.id, {
							content: [{ type: "text", text: "Antigravity ACP turn cancelled" }],
							isError: true,
						});
						return;
					}
					suspendedIds.add(call.id);
					queuedCalls.push(call);
					if (currentSink) {
						scheduleBatchFlush();
					}
				});
				this.activeTurns.set(sessionKey, controller);
			}

			// cleanup() owns ephemeral teardown once the prompt starts.
			unownedEphemeral = undefined;

			const wait = new Promise<void>((r) => {
				resolveWait = r;
			});

			const commitSync = (finalMsg: AssistantMessage, msgId: string | undefined) => {
				if (!isEphemeral && binding) {
					const nextTranscript = [...visible, finalMsg];
					binding.syncedCount = nextTranscript.length;
					binding.prefixHash = hashPrefix(nextTranscript, nextTranscript.length);
					binding.lastMessageId = msgId;
					binding.lastWarmAt = binding.lastRequestAt ?? Date.now();
					binding.lastTurnOk = true;
					this.onBindingSaved?.({
						piSessionId: sessionKey,
						acpSessionId: binding.acpSessionId,
						cwd: binding.cwd,
						syncedCount: binding.syncedCount,
						prefixHash: binding.prefixHash,
						systemHash: binding.systemHash,
						toolsSignature: binding.toolsSignature,
						...(binding.lastMessageId ? { lastMessageId: binding.lastMessageId } : {}),
					});
				}
			};

			controller.attachSink({
				onThinking: appendThinking,
				onText: appendText,
				onToolBatch: (calls) => finishToolCalls(controller, calls),
				onPromptDone: (res, used, msgId) =>
					finishDone(controller, res, used, (finalMsg) => commitSync(finalMsg, msgId)),
				onPromptError: (err, aborted) => finishError(err, aborted),
			});

			if (options?.signal) {
				onAbort = () => {
					controller.cancel("Antigravity ACP request aborted");
					finishError(new Error("Antigravity ACP request aborted"), true);
				};
				if (options.signal.aborted) {
					onAbort();
					return;
				}
				options.signal.addEventListener("abort", onAbort, { once: true });
			}

			if (!isEphemeral && binding) {
				binding.lastRequestAt = Date.now();
				binding.lastTurnOk = false;
			}
			void client
				.prompt(sessionId, outboundPrompt)
				.then((result) => {
					// Clearing activeTurn when AGY finishes early lets Pi's returning toolResult
					// flow cleanly into detached-result delivery on the same warm session.
					cleanup();
					if (currentSink) currentSink.onPromptDone(result, lastContextUsed, lastMessageId);
					else completedResult = result;
				})
				.catch((err: unknown) => {
					const error = err instanceof Error ? err : new Error(String(err));
					const aborted = cancelled || /\baborted\b/i.test(error.message);
					cleanup();
					if (currentSink) currentSink.onPromptError(error, aborted);
					else completedError = { error, aborted };
				});

			await wait;
		} catch (err) {
			if (unownedEphemeral) {
				this.ephemeralSessionIds.delete(unownedEphemeral.sessionId);
				void unownedEphemeral.client.closeSession(unownedEphemeral.sessionId);
			}
			const error = err instanceof Error ? err : new Error(String(err));
			const aborted = Boolean(options?.signal?.aborted) || /\baborted\b/i.test(error.message);
			finishError(error, aborted);
		} finally {
			if (options?.signal && onAbort) {
				options.signal.removeEventListener("abort", onAbort);
			}
		}
	}
}
