import { createHash, randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";

/**
 * `/rate good|bad [reason]` — one Signals API rating for this session, sent
 * to the Fireworks gateway. Stateless and local: costs no tokens and writes
 * nothing to disk. Mirrors Nexus's own `/rate` command.
 */

export const RATE_GATEWAY_URL = "https://api.fireworks.ai";
export const MAX_REASON_BYTES = 4096;
export const RATE_TIMEOUT_MS = 2500;
export const ACCOUNT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const DISALLOWED_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

export const USAGE_MESSAGE = "Usage: /rate good [reason] or /rate bad [reason] (handled locally, $0 tokens).";
export const INVALID_GATEWAY_MESSAGE =
	"Could not send rating: invalid Fireworks gateway URL (expected HTTPS api.fireworks.ai or *.api.fireworks.ai on default port 443).";

export type RateArgs = { ok: true; grade: "good" | "bad"; reason: string } | { ok: false; usageError: true };

export function sanitizeRateText(raw: unknown): string {
	return typeof raw === "string" ? raw.replace(DISALLOWED_CONTROL_RE, " ").trim() : "";
}

export function normalizeRateReason(raw: unknown): string {
	const cleaned = sanitizeRateText(raw);
	if (!cleaned) return "";
	if (Buffer.byteLength(cleaned, "utf8") <= MAX_REASON_BYTES) return cleaned;
	let out = "";
	let bytes = 0;
	for (const ch of cleaned) {
		const size = Buffer.byteLength(ch, "utf8");
		if (bytes + size > MAX_REASON_BYTES) break;
		out += ch;
		bytes += size;
	}
	return out.trimEnd();
}

export function parseRateArgs(rawArgs: string): RateArgs {
	const rest = rawArgs.trim();
	const match = /^(good|bad)(?:\s+([\s\S]*))?$/i.exec(rest);
	if (!match) return { ok: false, usageError: true };
	return {
		ok: true,
		grade: match[1]!.toLowerCase() as "good" | "bad",
		reason: normalizeRateReason(match[2] ?? ""),
	};
}

export function normalizeGatewayUrl(rawUrl: string | undefined, options: { allowLoopback?: boolean } = {}): string {
	const candidate = typeof rawUrl === "string" && rawUrl.trim() ? rawUrl.trim() : RATE_GATEWAY_URL;
	try {
		const parsed = new URL(candidate);
		if (parsed.username || parsed.password || parsed.search || parsed.hash) return "";
		const host = parsed.hostname.toLowerCase();
		const isGateway =
			parsed.protocol === "https:" && !parsed.port && (host === "api.fireworks.ai" || host.endsWith(".api.fireworks.ai"));
		const isLoopback =
			options.allowLoopback === true &&
			parsed.protocol === "http:" &&
			(host === "127.0.0.1" || host === "localhost" || host === "::1");
		if (!isGateway && !isLoopback) return "";
		return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
	} catch {
		return "";
	}
}

export interface RateCache {
	fingerprint?: string;
	accountId?: string;
}

export interface RateResult {
	ok: boolean;
	message: string;
	status?: number;
}

interface RequestResult {
	status: number;
	ok: boolean;
	body: unknown;
	headers: Headers;
}

async function requestJson(
	fetchFn: typeof fetch,
	url: string,
	init: RequestInit,
	timeoutMs: number,
): Promise<RequestResult | undefined> {
	try {
		const response = await fetchFn(url, { ...init, redirect: "error", signal: AbortSignal.timeout(Math.max(1, timeoutMs)) });
		let text = "";
		if (response.ok) text = await response.text();
		else await response.body?.cancel?.().catch(() => undefined);
		let body: unknown;
		if (text) {
			try {
				body = JSON.parse(text);
			} catch {
				body = undefined;
			}
		}
		return { status: response.status, ok: response.ok, body, headers: response.headers };
	} catch {
		return undefined;
	}
}

async function verifyAccountId(
	apiKey: string,
	options: { base: string; timeoutMs: number; fetchFn: typeof fetch; cache?: RateCache | null },
): Promise<{ ok: true; accountId: string } | { ok: false; rejected?: boolean }> {
	const fingerprint = createHash("sha256").update(`${options.base}\n${apiKey}`).digest("hex");
	const cached = options.cache;
	if (cached?.fingerprint === fingerprint && ACCOUNT_ID_RE.test(cached.accountId ?? "")) {
		return { ok: true, accountId: cached.accountId! };
	}
	const verified = await requestJson(options.fetchFn, `${options.base}/verifyApiKey`, {
		method: "GET",
		headers: { Authorization: `Bearer ${apiKey}` },
	}, options.timeoutMs);
	const accountId = String(verified?.headers.get("x-fireworks-account-id") ?? "").trim().replace(/^accounts\//, "");
	if (verified?.ok && ACCOUNT_ID_RE.test(accountId)) {
		if (cached) {
			cached.fingerprint = fingerprint;
			cached.accountId = accountId;
		}
		return { ok: true, accountId };
	}
	if (verified?.status === 401 || verified?.status === 403) {
		if (cached) {
			cached.fingerprint = undefined;
			cached.accountId = undefined;
		}
		return { ok: false, rejected: true };
	}
	return { ok: false };
}

function recordedReason(body: unknown): boolean | null {
	const signals = (body as { signals?: unknown } | undefined)?.signals;
	if (!Array.isArray(signals)) return null;
	return signals.some((signal) => {
		const entry = signal as { signalName?: unknown; signal_name?: unknown };
		return (entry?.signalName ?? entry?.signal_name) === "user_rating_reason";
	});
}

function submitMessage(result: { ok: boolean; status?: number; reasonUnsupported?: boolean; reasonRecorded?: boolean }): string {
	if (result.ok) {
		if (result.reasonUnsupported) return "✓ Rating recorded ($0 tokens; feedback text is not enabled for this account).";
		return result.reasonRecorded ? "✓ Rating and feedback recorded ($0 tokens)." : "✓ Rating recorded ($0 tokens).";
	}
	if (result.status === 401) return "Could not record rating: Fireworks API key was rejected — run `nexus login`.";
	if (result.status === 403) return "Session ratings are not enabled for this account.";
	if (result.status === 404) return "Session ratings are not available on this gateway.";
	if (result.status === 429) return "Rate limited while sending rating — please try /rate again shortly.";
	return "Could not send rating right now — please try /rate again.";
}

export async function rateSession(options: {
	args?: string;
	sessionId: string;
	apiKey: string;
	timeoutMs?: number;
	fetchFn?: typeof fetch;
	env?: NodeJS.ProcessEnv;
	cache?: RateCache | null;
}): Promise<RateResult> {
	const env = options.env ?? process.env;
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	try {
		if (env.NEXUS_RATINGS === "0") return { ok: false, message: "Session ratings are disabled (NEXUS_RATINGS=0)." };
		const parsed = parseRateArgs(options.args ?? "");
		if (!parsed.ok) return { ok: false, message: USAGE_MESSAGE };
		const sessionId = options.sessionId.trim();
		if (!SESSION_ID_RE.test(sessionId)) return { ok: false, message: "Could not record rating: missing session id." };
		const apiKey = options.apiKey.trim();
		if (!apiKey) return { ok: false, message: "Could not record rating: no Fireworks API key found — run `nexus login`." };
		const base = normalizeGatewayUrl(env.NEXUS_GATEWAY_URL, { allowLoopback: fetchFn !== globalThis.fetch });
		if (!base) return { ok: false, message: INVALID_GATEWAY_MESSAGE };
		const deadline = Date.now() + Math.max(1, options.timeoutMs ?? RATE_TIMEOUT_MS);
		const verified = await verifyAccountId(apiKey, {
			base,
			timeoutMs: Math.min(1200, deadline - Date.now()),
			fetchFn,
			cache: options.cache,
		});
		if (!verified.ok) {
			return {
				ok: false,
				message: verified.rejected
					? "Could not record rating: Fireworks API key was rejected — run `nexus login`."
					: "Could not verify your Fireworks account right now — please try /rate again.",
			};
		}
		const endpoint = `${base}/v1/accounts/${encodeURIComponent(verified.accountId)}/signals:batch`;
		const externalEventId = randomUUID();
		const send = async (reason: string): Promise<{ ok: boolean; status?: number; reasonUnsupported?: boolean; reasonRecorded?: boolean }> => {
			const remaining = deadline - Date.now();
			if (remaining <= 0) return { ok: false };
			const item = { session_id: sessionId, external_event_id: externalEventId, grade: parsed.grade, ...(reason ? { reason } : {}) };
			const reply = await requestJson(fetchFn, endpoint, {
				method: "POST",
				headers: { "Content-Type": "application/json", "X-Api-Key": apiKey },
				body: JSON.stringify({ signals: [item] }),
			}, remaining);
			if (!reply) return { ok: false };
			if (reply.ok) {
				const recorded = reason ? recordedReason(reply.body) : null;
				return { ok: true, status: reply.status, reasonRecorded: recorded === true, reasonUnsupported: recorded === false };
			}
			if (reply.status === 409) return { ok: true, status: 409, reasonRecorded: false, reasonUnsupported: false };
			return { ok: false, status: reply.status };
		};
		const first = await send(parsed.reason);
		if (first.ok) return { ok: true, message: submitMessage(first), status: first.status };
		if (parsed.reason && (first.status === 400 || first.status === 403) && deadline - Date.now() > 250) {
			const fallback = await send("");
			if (fallback.ok) return { ok: true, message: "✓ Rating recorded ($0 tokens; feedback text is not enabled for this account).", status: fallback.status };
		}
		if (first.status === 401 || first.status === 403) {
			if (options.cache) {
				options.cache.fingerprint = undefined;
				options.cache.accountId = undefined;
			}
		}
		return { ok: false, message: submitMessage(first), status: first.status };
	} catch {
		return { ok: false, message: "Could not send rating right now — please try /rate again." };
	}
}
