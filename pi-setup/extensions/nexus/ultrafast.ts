/**
 * The account's Ultra-fast boost, as Nexus's own Pi extension reads it: a
 * read-only status check against the Fireworks gateway, every two minutes at
 * most, whose result is the `ϟ Ultra-fast 100%, 5h 00m left` footer badge.
 * The boost itself is account-level and needs nothing in the request.
 */

export const GATEWAY_URL = "https://api.fireworks.ai";
export const BOOST_CHECK_MS = 2 * 60_000;
export const BADGE_REFRESH_MS = 15_000;
export const FETCH_TIMEOUT_MS = 10_000;
export const MAX_RESPONSE_CHARS = 256 * 1024;

export interface BoostStatus {
	active: boolean;
	activatedAt: number | null;
	expiresAt: number | null;
}

export const INACTIVE: BoostStatus = { active: false, activatedAt: null, expiresAt: null };

export interface BoostParts {
	share: string;
	left: string;
}

export interface BoostCache {
	fingerprint?: string;
	accountId?: string;
}

function parseTime(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value !== "string" || !value.trim()) return null;
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? ms : null;
}

function field(object: any, camel: string, snake: string): unknown {
	return object?.[camel] ?? object?.[snake];
}

/** The running window on this machine's clock, or null when Ultra-fast is off or no window runs. */
export function runningWindow(response: unknown, now: number): { start: number | null; end: number | null } | null {
	if (!response || typeof response !== "object") return null;
	if (field(response, "featureAvailable", "feature_available") !== true) return null;
	const window = field(response, "activeWindow", "active_window");
	if (!window || typeof window !== "object") return null;
	const readTime = parseTime(field(response, "readTime", "read_time"));
	const skew = readTime == null ? 0 : now - readTime;
	const shift = (time: number | null) => (time == null ? null : time + skew);
	const start = shift(parseTime(field(window, "startTime", "start_time")));
	const end = shift(parseTime(field(window, "endTime", "end_time")));
	if (end != null && end <= now) return null;
	return { start, end };
}

export function formatTimeLeft(ms: number): string {
	const minutes = Math.max(0, Math.ceil(ms / 60_000));
	if (minutes < 60) return `${minutes}m`;
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function badgeParts(status: BoostStatus | null | undefined, now: number): BoostParts | null {
	if (!status || status.active !== true) return null;
	const { activatedAt, expiresAt } = status;
	if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= now) return null;
	const total = typeof activatedAt === "number" && Number.isFinite(activatedAt) ? expiresAt - activatedAt : 0;
	const share = total > 0 ? `${Math.min(100, Math.max(0, Math.round(((expiresAt - now) / total) * 100)))}%` : "";
	return { share, left: formatTimeLeft(expiresAt - now) };
}

export function ultraFastBadge(parts: BoostParts | null | undefined): string | undefined {
	if (!parts) return undefined;
	return `ϟ Ultra-fast ${[parts.share, `${parts.left} left`].filter(Boolean).join(", ")}`;
}

export function boostChecksDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.NEXUS_ULTRAFAST_STATUS === "0" || env.NEXUS_TEST === "1";
}

function fingerprint(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `${text.length}:${hash.toString(16)}`;
}

function fireworksKey(value: unknown): string {
	return typeof value === "string" && value.trim().startsWith("fw_") ? value.trim() : "";
}

/**
 * Ask the gateway whether a boost window is running: the account's
 * `nexusUltrafastStatus`. `null` means no answer (network, 429, 5xx, key not
 * verified) — keep what was last shown; `INACTIVE` is a definite no.
 */
export async function fetchBoostStatus(options: {
	key: string;
	now: number;
	fetchFn?: typeof fetch;
	cache?: BoostCache;
	timeoutMs?: number;
}): Promise<BoostStatus | null> {
	const fetchFn = options.fetchFn ?? globalThis.fetch;
	const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
	const cache = options.cache ?? {};
	const key = fireworksKey(options.key);
	if (!key) return null;
	try {
		const headers = { Authorization: `Bearer ${key}` };
		const print = fingerprint(`${GATEWAY_URL}\n${key}`);
		let accountId = cache.fingerprint === print ? (cache.accountId ?? "") : "";
		if (!accountId) {
			const verified = await fetchFn(`${GATEWAY_URL}/verifyApiKey`, {
				headers,
				redirect: "error",
				signal: AbortSignal.timeout(timeoutMs),
			});
			accountId = String(verified.headers.get("x-fireworks-account-id") ?? "").trim().replace(/^accounts\//, "");
			if (!verified.ok || !accountId) return null;
			cache.fingerprint = print;
			cache.accountId = accountId;
		}
		const account = `${GATEWAY_URL}/v1/accounts/${encodeURIComponent(accountId)}`;
		const response = await fetchFn(`${account}/nexusUltrafastStatus`, {
			headers,
			redirect: "error",
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (response.status === 401 || response.status === 403) {
			cache.fingerprint = undefined;
			cache.accountId = undefined;
		}
		if (response.status >= 400 && response.status < 500 && response.status !== 429) return { ...INACTIVE };
		if (!response.ok) return null;
		const text = await response.text();
		if (text.length > MAX_RESPONSE_CHARS) return null;
		let body: unknown;
		try {
			body = JSON.parse(text);
		} catch {
			return null;
		}
		const window = runningWindow(body, options.now);
		if (!window) return { ...INACTIVE };
		return { active: true, activatedAt: window.start, expiresAt: window.end };
	} catch {
		return null;
	}
}

/** One status chain at a time, at most once per BOOST_CHECK_MS; `tick` never throws or waits. */
export function createBoostChecker(options: {
	check: () => Promise<BoostStatus | null>;
	onStatus: (status: BoostStatus) => void;
	now?: () => number;
}): { tick(): void } {
	const now = options.now ?? Date.now;
	let checking = false;
	let lastCheck = Number.NEGATIVE_INFINITY;
	return {
		tick() {
			try {
				if (checking) return;
				const at = now();
				if (at - lastCheck < BOOST_CHECK_MS) return;
				lastCheck = at;
				checking = true;
				Promise.resolve()
					.then(options.check)
					.then((status) => {
						if (status) options.onStatus(status);
					})
					.catch(() => {})
					.finally(() => {
						checking = false;
					});
			} catch {
				checking = false;
			}
		},
	};
}
