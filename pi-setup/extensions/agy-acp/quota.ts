import { resolveAgyBinary, runAgyCommand } from "./process";
import { isRecord } from "./protocol";

const USAGE_TIMEOUT_MS = 30_000;
const USAGE_CACHE_TTL_MS = 5 * 60_000;
const TURN_REFRESH_MIN_INTERVAL_MS = 3 * 60_000;

export interface AgyQuotaBucket {
	id: string;
	name: string;
	window: string;
	remainingFraction: number;
	resetTime?: string;
}

export interface AgyQuotaGroup {
	name: string;
	buckets: AgyQuotaBucket[];
}

export interface AgyQuotaSnapshot {
	fetchedAt: number;
	groups: AgyQuotaGroup[];
	gemini5h?: AgyQuotaBucket;
	geminiWeekly?: AgyQuotaBucket;
	thirdParty5h?: AgyQuotaBucket;
	thirdPartyWeekly?: AgyQuotaBucket;
}

export function isThirdPartyAgyModel(modelId: string | undefined): boolean {
	if (!modelId) return false;
	return /^(?:claude|gpt|o[134])[-_]/i.test(modelId);
}

export function parseAgyUsageJson(raw: string, now = Date.now()): AgyQuotaSnapshot | undefined {
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed)) return undefined;
	const command = isRecord(parsed.command) ? parsed.command : undefined;
	const data = isRecord(command?.data) ? command.data : parsed;
	const rawGroups = Array.isArray(data.groups) ? data.groups : [];

	const groups: AgyQuotaGroup[] = [];
	let gemini5h: AgyQuotaBucket | undefined;
	let geminiWeekly: AgyQuotaBucket | undefined;
	let thirdParty5h: AgyQuotaBucket | undefined;
	let thirdPartyWeekly: AgyQuotaBucket | undefined;

	for (const entry of rawGroups) {
		if (!isRecord(entry) || typeof entry.name !== "string") continue;
		const rawBuckets = Array.isArray(entry.buckets) ? entry.buckets : [];
		const buckets: AgyQuotaBucket[] = [];
		for (const b of rawBuckets) {
			if (!isRecord(b) || b.disabled === true) continue;
			if (typeof b.remaining_fraction !== "number" || !Number.isFinite(b.remaining_fraction)) {
				continue;
			}
			const id = typeof b.id === "string" ? b.id : "";
			const name = typeof b.name === "string" ? b.name : id;
			const win = typeof b.window === "string" ? b.window : "";
			const resetRaw = typeof b.reset_time === "string" ? b.reset_time : undefined;
			const resetTime =
				resetRaw && !resetRaw.startsWith("1970-01-01") ? resetRaw : undefined;
			const bucket: AgyQuotaBucket = {
				id,
				name,
				window: win,
				remainingFraction: Math.max(0, Math.min(1, b.remaining_fraction)),
				...(resetTime ? { resetTime } : {}),
			};
			buckets.push(bucket);
			if (id === "gemini-5h" || (/gemini/i.test(entry.name) && win === "5h")) {
				gemini5h = bucket;
			} else if (id === "gemini-weekly" || (/gemini/i.test(entry.name) && win === "weekly")) {
				geminiWeekly = bucket;
			} else if (id === "3p-5h" || (/claude|gpt|3p/i.test(entry.name) && win === "5h")) {
				thirdParty5h = bucket;
			} else if (id === "3p-weekly" || (/claude|gpt|3p/i.test(entry.name) && win === "weekly")) {
				thirdPartyWeekly = bucket;
			}
		}
		if (buckets.length > 0) {
			groups.push({ name: entry.name, buckets });
		}
	}

	if (groups.length === 0) return undefined;
	return { fetchedAt: now, groups, gemini5h, geminiWeekly, thirdParty5h, thirdPartyWeekly };
}

export function formatResetCountdown(resetTime: string | undefined, now = Date.now()): string {
	if (!resetTime) return "";
	const target = Date.parse(resetTime);
	if (!Number.isFinite(target) || target <= now) return "";
	const sec = Math.floor((target - now) / 1000);
	const days = Math.floor(sec / 86_400);
	const hours = Math.floor((sec % 86_400) / 3_600);
	const mins = Math.floor((sec % 3_600) / 60);
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${mins}m`;
	return `${mins}m`;
}

export function formatQuotaHudLabel(
	snapshot: AgyQuotaSnapshot,
	now = Date.now(),
	modelId?: string,
): {
	text: string;
	alert?: "warning" | "error";
} | undefined {
	const use3p = isThirdPartyAgyModel(modelId);
	const bucket5h = use3p ? snapshot.thirdParty5h : snapshot.gemini5h;
	const bucketWeekly = use3p ? snapshot.thirdPartyWeekly : snapshot.geminiWeekly;
	const parts: string[] = [];
	let lowest = 1;
	if (bucket5h) {
		const pct = Math.round(bucket5h.remainingFraction * 100);
		lowest = Math.min(lowest, bucket5h.remainingFraction);
		const countdown =
			bucket5h.remainingFraction <= 0.2 ? formatResetCountdown(bucket5h.resetTime, now) : "";
		parts.push(countdown ? `5h ${pct}% (${countdown})` : `5h ${pct}%`);
	}
	if (bucketWeekly) {
		const pct = Math.round(bucketWeekly.remainingFraction * 100);
		lowest = Math.min(lowest, bucketWeekly.remainingFraction);
		const countdown =
			bucketWeekly.remainingFraction <= 0.2
				? formatResetCountdown(bucketWeekly.resetTime, now)
				: "";
		parts.push(countdown ? `wk ${pct}% (${countdown})` : `wk ${pct}%`);
	}
	if (parts.length === 0) return undefined;
	const alert = lowest <= 0.05 ? "error" : lowest <= 0.2 ? "warning" : undefined;
	const prefix = use3p ? "agy 3p" : "agy";
	return { text: `${prefix} ${parts.join(" · ")}`, alert };
}

export function formatQuotaReport(snapshot: AgyQuotaSnapshot, now = Date.now()): string {
	const lines: string[] = ["Antigravity quota"];
	for (const group of snapshot.groups) {
		lines.push("", `   ${group.name}`);
		for (const bucket of group.buckets) {
			const pct = `${Math.round(bucket.remainingFraction * 100)}%`.padStart(4);
			const reset = formatResetCountdown(bucket.resetTime, now);
			const suffix = reset ? ` (resets in ${reset})` : "";
			lines.push(`     ${bucket.name.padEnd(26)} ${pct}${suffix}`);
		}
	}
	return lines.join("\n");
}

export class AgyQuotaTracker {
	private cached?: AgyQuotaSnapshot;
	private inflight?: Promise<AgyQuotaSnapshot | undefined>;

	get snapshot(): AgyQuotaSnapshot | undefined {
		return this.cached;
	}

	invalidate(): void {
		this.cached = undefined;
	}

	shouldRefreshAfterTurn(now = Date.now()): boolean {
		return !this.cached || now - this.cached.fetchedAt >= TURN_REFRESH_MIN_INTERVAL_MS;
	}

	async fetch(options?: { force?: boolean; binary?: string }): Promise<AgyQuotaSnapshot | undefined> {
		const force = options?.force === true;
		if (!force && this.cached && Date.now() - this.cached.fetchedAt < USAGE_CACHE_TTL_MS) {
			return this.cached;
		}
		if (this.inflight) return this.inflight;

		const binary = options?.binary ?? resolveAgyBinary();
		this.inflight = runAgyCommand(["usage", "--json"], { binary, timeoutMs: USAGE_TIMEOUT_MS })
			.then((res) => (res.ok ? parseAgyUsageJson(res.stdout) : undefined))
			.then((snap) => {
				if (snap) this.cached = snap;
				return snap ?? this.cached;
			})
			.finally(() => {
				this.inflight = undefined;
			});
		return this.inflight;
	}
}
