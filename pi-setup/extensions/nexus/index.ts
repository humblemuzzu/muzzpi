/**
 * nexus — Fireworks Nexus in pi: the served-model line while a Fireworks
 * router answers, the Ultra-fast boost badge, the saved Anthropic and OpenAI
 * keys as request headers, `/nexus` for sign-in state, the coding model list
 * and copying the key `nexus login` stored into pi's auth.json, and `/rate`.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { completeWords, findWord, splitArgs, unknownWord, type Word } from "../tools/lib/command-args";
import { canShowMenu, menuAsText, showMenu } from "../tools/lib/command-menu";
import { modelLabel } from "../tools/lib/model-labels";
import {
	AUTH_OWNER,
	authPath,
	exportFireworksKey,
	NEXUS_INSTALL_URL,
	readFireworksCredential,
	readNexusConfig,
	runNexus,
	savedProviderHeaders,
	writeFireworksCredential,
} from "./bridge";
import { rateSession, type RateCache } from "./rate";
import { PROVIDER_ID, formatStatus, servedStatus } from "./served";
import { describeExpiry, describeSignIn, parseNexusStatus } from "./status";
import {
	BADGE_REFRESH_MS,
	INACTIVE,
	badgeParts,
	boostChecksDisabled,
	createBoostChecker,
	fetchBoostStatus,
	ultraFastBadge,
	type BoostCache,
	type BoostStatus,
} from "./ultrafast";

const STATUS_KEY = "nexus-auto";
const ULTRAFAST_STATUS_KEY = "nexus-ultrafast";
const INSTALL_HINT = `curl -fsSL ${NEXUS_INSTALL_URL} | bash`;
const RATE_COMMAND_DESCRIPTION = "Rate this Pi session (good [reason] or bad [reason], $0 tokens)";

const WORDS: Word[] = [
	{ name: "status", description: "sign-in, key expiry, provider keys and pi's Fireworks auth" },
	{ name: "models", description: "the coding models Nexus lists for this account" },
	{ name: "connect", aliases: ["key", "sync"], description: "save Nexus CLI's Fireworks key into pi's auth.json" },
];
const USAGE = WORDS.map((w) => `/nexus ${w.name.padEnd(7)} ${w.description}`);

let boost: BoostStatus | null = null;

interface MessageLike {
	role?: string;
	provider?: string;
	model?: string;
	responseModel?: unknown;
	stopReason?: string;
}

function branchMessages(ctx: ExtensionContext): MessageLike[] {
	const entries = ctx.sessionManager.getBranch() as Array<{ type?: string; message?: MessageLike }>;
	return entries.filter((entry) => entry?.type === "message" && entry.message).map((entry) => entry.message!);
}

async function modelsReport(): Promise<{ text: string; level: "info" | "error" }> {
	const result = await runNexus(["model", "list"], { timeoutMs: 8000 });
	if (result.missing) return { text: `Nexus CLI not installed. Install it:\n  ${INSTALL_HINT}`, level: "error" };
	const out = (result.stdout || result.stderr).trim();
	if (!result.ok && !out) return { text: `nexus model list failed (exit ${result.code ?? "?"}).`, level: "error" };
	return { text: out || "nexus model list printed nothing.", level: result.ok ? "info" : "error" };
}

async function statusReport(ctx: ExtensionContext): Promise<string> {
	const lines: string[] = [];
	const status = await runNexus(["status", "--json"], { timeoutMs: 4000 });
	if (status.missing) {
		lines.push("⚪ Nexus CLI not installed.", `   install : ${INSTALL_HINT}`, "   sign in : nexus login");
	} else {
		const parsed = parseNexusStatus(status.stdout);
		if (!parsed) {
			const detail = (status.stderr || status.stdout).trim();
			lines.push(detail ? `Nexus status failed: ${detail}` : `Nexus status failed (exit ${status.code ?? "?"}).`);
		} else {
			lines.push(`${parsed.cliVersion ? `Nexus CLI v${parsed.cliVersion} · ` : ""}${describeSignIn(parsed)}`);
			const expiry = describeExpiry(parsed.keyExpiresAt);
			if (expiry) lines.push(`   key      : ${expiry}`);
			else if (parsed.activeKeySource === "none" || parsed.signedIn === false) lines.push("   key      : none stored — run `nexus login`");
			if (parsed.backendLabel) lines.push(`   storage  : ${parsed.backendLabel}`);
			if (parsed.inferenceHost) lines.push(`   inference: ${parsed.inferenceHost}`);
		}
	}

	const auth = ctx.modelRegistry.getProviderAuthStatus(PROVIDER_ID);
	const credential = readFireworksCredential(authPath());
	const hasAuto = Boolean(ctx.modelRegistry.find(PROVIDER_ID, "auto"));
	const served = servedStatus(ctx.model ?? undefined, branchMessages(ctx));
	const config = readNexusConfig();
	const headers = savedProviderHeaders(config);
	const keyHeaders = savedProviderHeaders(config ? { ...config, auto: undefined } : undefined);
	const savedKeys = [keyHeaders["x-anthropic-api-key"] ? "Anthropic" : undefined, keyHeaders["x-openai-api-key"] ? "OpenAI" : undefined].filter(Boolean);
	const scope = headers["x-nexus-providers"];
	const keysLine = savedKeys.length === 0
		? "none saved locally (Provider Keys from the Nexus dashboard need no headers)"
		: scope
			? `${savedKeys.join(" + ")} saved with nexus auto (not sent: auto is scoped to ${scope})`
			: `${savedKeys.join(" + ")} saved with nexus auto (sent as headers)`;
	lines.push(
		"",
		"pi",
		`   auth   : ${auth.configured ? `configured (${auth.label ?? auth.source ?? "credential"})` : "not configured"}${credential?.managedBy === AUTH_OWNER ? " · managed by /nexus connect" : ""}`,
		`   model  : fireworks/auto ${hasAuto ? "present" : "missing from models.json"}`,
		`   keys   : ${keysLine}`,
	);
	const badge = ultraFastBadge(badgeParts(boost, Date.now()));
	if (badge) lines.push(`   boost  : ${badge}`);
	if (ctx.model?.provider === PROVIDER_ID) lines.push(`   current: ${modelLabel(ctx.model) ?? ctx.model.id}${served ? ` · ${served}` : ""}`);

	if (!auth.configured) lines.push("", "Next: run `nexus login` in a terminal, then /nexus connect.");
	else if (credential?.managedBy === AUTH_OWNER && status.missing) lines.push("", "Note: pi's key came from Nexus CLI; refresh it in a terminal with `nexus login --force`.");
	return lines.join("\n");
}

async function connect(ctx: ExtensionCommandContext): Promise<void> {
	const key = await exportFireworksKey();
	if (!key) {
		const probe = await runNexus(["status", "--json"], { timeoutMs: 4000 });
		if (probe.missing) {
			ctx.ui.notify(`Nexus CLI not installed. Install it, then sign in:\n  ${INSTALL_HINT}\n  nexus login`, "error");
			return;
		}
		ctx.ui.notify("Nexus CLI has no stored Fireworks key. Run `nexus login` in a terminal, then /nexus connect again.", "error");
		return;
	}
	const result = writeFireworksCredential(authPath(), key);
	if (!result.ok) {
		ctx.ui.notify(`Could not update auth.json: ${result.error}`, "error");
		return;
	}
	try {
		await ctx.modelRegistry.refresh({ allowNetwork: false, providers: [PROVIDER_ID] });
	} catch {
		/* the next /model open reloads it anyway */
	}
	ctx.ui.notify(
		result.changed
			? "Fireworks key saved from Nexus CLI into pi's auth.json. Pick fireworks/auto with /model."
			: "pi's auth.json already holds the current Nexus key.",
		"info",
	);
}

async function refreshManagedKey(ctx: ExtensionContext): Promise<void> {
	const credential = readFireworksCredential(authPath());
	if (credential?.managedBy !== AUTH_OWNER) return;
	const key = await exportFireworksKey();
	if (!key || key === credential.key) return;
	const result = writeFireworksCredential(authPath(), key);
	if (!result.ok) return;
	try {
		await ctx.modelRegistry.refresh({ allowNetwork: false, providers: [PROVIDER_ID] });
	} catch {
		/* the new key is in auth.json either way */
	}
	if (ctx.hasUI) ctx.ui.notify("Nexus key refreshed from Nexus CLI.", "info");
}

async function resolveProviderKey(ctx: ExtensionContext, timeoutMs: number): Promise<string> {
	const getter = (ctx.modelRegistry as { getApiKeyForProvider?: (provider: string) => Promise<string | undefined> }).getApiKeyForProvider;
	if (typeof getter !== "function") return "";
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const raced = await Promise.race([
			Promise.resolve().then(() => getter.call(ctx.modelRegistry, PROVIDER_ID)),
			new Promise<string>((resolve) => {
				timer = setTimeout(() => resolve(""), Math.max(1, timeoutMs));
				timer.unref?.();
			}),
		]);
		return typeof raced === "string" ? raced : "";
	} catch {
		return "";
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

export default function nexusExtension(pi: ExtensionAPI) {
	let shown: string | undefined;
	let requestStartedAt: number | undefined;
	let lastTps: number | undefined;
	let badgeTimer: ReturnType<typeof setInterval> | undefined;
	let badgeGeneration = 0;
	const badgeCache: BoostCache = {};
	const rateCache: RateCache = {};

	const show = (ctx: ExtensionContext, text: string | undefined) => {
		if (text === shown) return;
		shown = text;
		if (!ctx.hasUI) return;
		try {
			ctx.ui.setStatus(STATUS_KEY, text);
		} catch {
			/* the session was replaced */
		}
	};

	const refresh = (ctx: ExtensionContext, model = ctx.model) => {
		try {
			show(ctx, formatStatus(model ?? undefined, branchMessages(ctx), model?.provider === PROVIDER_ID ? lastTps : undefined));
		} catch {
			/* no branch yet */
		}
	};

	const paintBadge = (ctx: ExtensionContext, model = ctx.model) => {
		if (!ctx.hasUI) return;
		try {
			const text = model?.provider === PROVIDER_ID ? ultraFastBadge(badgeParts(boost, Date.now())) : undefined;
			ctx.ui.setStatus(ULTRAFAST_STATUS_KEY, text);
		} catch {
			/* the session was replaced */
		}
	};

	const stopBadge = () => {
		badgeGeneration += 1;
		if (badgeTimer) clearInterval(badgeTimer);
		badgeTimer = undefined;
	};

	const startBadge = (ctx: ExtensionContext) => {
		stopBadge();
		const generation = badgeGeneration;
		boost = null;
		if (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui.setStatus !== "function") return;
		if (boostChecksDisabled()) {
			try {
				ctx.ui.setStatus(ULTRAFAST_STATUS_KEY, undefined);
			} catch {
				/* no footer */
			}
			return;
		}
		const checker = createBoostChecker({
			check: async () => {
				const key = await resolveProviderKey(ctx, 1500);
				if (!key.trim().startsWith("fw_")) return { ...INACTIVE };
				return fetchBoostStatus({ key, now: Date.now(), cache: badgeCache });
			},
			onStatus: (status) => {
				if (generation !== badgeGeneration) return;
				boost = status.active ? status : null;
				paintBadge(ctx);
			},
		});
		const tick = () => {
			if (generation !== badgeGeneration) return;
			try {
				checker.tick();
			} catch {
				/* never let the badge break pi */
			}
			paintBadge(ctx);
		};
		tick();
		badgeTimer = setInterval(tick, BADGE_REFRESH_MS);
		badgeTimer.unref?.();
	};

	pi.on("session_start", async (_event, ctx) => {
		shown = undefined;
		requestStartedAt = undefined;
		lastTps = undefined;
		refresh(ctx);
		startBadge(ctx);
		void refreshManagedKey(ctx).catch(() => undefined);
	});

	pi.on("session_shutdown", () => {
		stopBadge();
	});

	pi.on("model_select", (event, ctx) => {
		lastTps = undefined;
		requestStartedAt = undefined;
		const model = event.model ?? ctx.model;
		refresh(ctx, model);
		paintBadge(ctx, model);
	});

	pi.on("session_tree", (_event, ctx) => {
		refresh(ctx);
		paintBadge(ctx);
	});

	pi.on("before_provider_request", (_event, ctx) => {
		requestStartedAt = ctx.model?.provider === PROVIDER_ID ? Date.now() : undefined;
		return undefined;
	});

	pi.on("message_update", (event, ctx) => {
		const message = event.message as MessageLike | undefined;
		if (!message?.responseModel) return;
		try {
			show(ctx, formatStatus(ctx.model ?? undefined, [message]));
		} catch {
			/* never let the footer break a turn */
		}
	});

	pi.on("message_end", (event, ctx) => {
		const message = event.message as MessageLike | undefined;
		if (message?.role !== "assistant") return;
		const selected = ctx.model ?? undefined;
		try {
			const failed = ["error", "aborted"].includes(message.stopReason ?? "");
			const pair = servedStatus(selected, [message]);
			if (failed && !pair && !message.responseModel) return;
			if (selected?.provider === PROVIDER_ID) {
				const started = requestStartedAt;
				requestStartedAt = undefined;
				if (!failed && started !== undefined) {
					const output = Number((message as { usage?: { output?: unknown } }).usage?.output ?? 0);
					const elapsed = Date.now() - started;
					if (output > 0 && elapsed >= 100) lastTps = output / (elapsed / 1000);
				}
			} else {
				lastTps = undefined;
			}
			show(ctx, formatStatus(selected, [message], lastTps));
		} catch {
			/* never let the footer break a turn */
		}
	});

	pi.on("before_provider_headers", (event, ctx) => {
		try {
			if (ctx.model?.provider !== PROVIDER_ID) return;
			const wanted = savedProviderHeaders(readNexusConfig());
			const have = new Set(Object.keys(event.headers ?? {}).map((name) => name.toLowerCase()));
			for (const [name, value] of Object.entries(wanted)) {
				if (!have.has(name)) event.headers[name] = value;
			}
		} catch {
			/* a missing or unreadable Nexus config never blocks a request */
		}
	});

	pi.registerCommand("nexus", {
		description: "Fireworks Nexus: sign-in status, coding models, and saving the Nexus key into pi",
		getArgumentCompletions: (prefix) => completeWords(WORDS, prefix),
		handler: async (args, ctx) => {
			const { word } = splitArgs(args);
			const found = word ? findWord(WORDS, word) : undefined;
			if (word && !found) return ctx.ui.notify(unknownWord("nexus", word, WORDS), "error");
			let choice = found?.name;
			if (!choice) {
				const report = await statusReport(ctx);
				const spec = {
					title: "Nexus · Fireworks",
					status: report.split("\n"),
					items: [
						{ id: "status", label: "Show status", description: "sign-in, key expiry, provider keys and pi's Fireworks auth" },
						{ id: "models", label: "List coding models", description: "nexus model list: the aliases and pinned models Nexus offers" },
						{ id: "connect", label: "Save the Nexus key into pi", description: "copies the key from `nexus login` into pi's auth.json" },
					],
				};
				if (!canShowMenu(ctx)) return ctx.ui.notify(menuAsText(spec, USAGE), "info");
				choice = (await showMenu(ctx, spec))?.id;
			}
			if (!choice) return;
			if (choice === "connect") return connect(ctx);
			if (choice === "models") {
				const report = await modelsReport();
				return ctx.ui.notify(report.text, report.level);
			}
			return ctx.ui.notify(await statusReport(ctx), "info");
		},
	});

	pi.registerCommand("rate", {
		description: RATE_COMMAND_DESCRIPTION,
		getArgumentCompletions: (prefix) => {
			const trimmed = String(prefix ?? "").trimStart();
			if (trimmed.includes(" ")) return null;
			const lower = trimmed.toLowerCase();
			const items = [
				{ value: "good", label: "good", description: "Positive session rating" },
				{ value: "bad", label: "bad", description: "Negative session rating" },
			].filter((item) => item.value.startsWith(lower));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const sessionId = String(ctx.sessionManager?.getSessionId?.() ?? "").trim();
			const key = await resolveProviderKey(ctx, 1000);
			const result = await rateSession({
				args: String(args ?? ""),
				sessionId,
				apiKey: key,
				cache: rateCache,
			});
			ctx.ui.notify(result.message, result.ok ? "info" : "warning");
		},
	});
}
