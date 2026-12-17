/**
 * deepseek peak / off-peak pricing clock — pure logic, no I/O, no network.
 *
 * WHY NO API: DeepSeek defines its peak windows in **UTC**, and every machine
 * already knows UTC exactly (`Date.getUTCHours()` — no timezone database, no
 * DST, no conversion). A time API would add a network round-trip, a failure
 * mode, and a cache, to learn something the process already holds. The only
 * way this can be wrong is if the system clock itself is wrong, and a time API
 * would not fix that for any other program on the machine either.
 *
 * SOURCE OF THE NUMBERS (2026-11-08):
 *   https://api-docs.deepseek.com/quick_start/pricing.md — DeepSeek-V4.1-Flash
 *   (`deepseek-flash`) off-peak: cache-hit $0.003, cache-miss $0.15,
 *   output $0.6 per 1M tokens. Peak = 2× off-peak. Peak hours
 *   01:00-04:00 and 06:00-10:00 UTC Mon–Fri, "excluding Chinese public
 *   holidays"; weekends and those holidays are off-peak in full.
 *
 * Corroborated independently: those windows are Beijing (UTC+8) 09:00-12:00
 * and 14:00-18:00, i.e. Chinese office hours — 01+8=09, 04+8=12, 06+8=14,
 * 10+8=18. Two sources agreeing on hour-aligned boundaries is why the
 * half-open [start, end) reading below is safe.
 */

import { EFFECTIVE_FROM_MS, isPeakAt, PEAK_MULTIPLIER, PEAK_WINDOWS_UTC } from "../stats/core/prices/deepseek-peak";

/**
 * The windows, the weekend rule and China's holidays are the shared stats core's (synced from Broski by
 * stats/sync-core.ts), so this clock and /stats agree on every instant. The holidays need each November's
 * State Council notice, added there.
 */
export {
	CHINA_HOLIDAYS,
	EFFECTIVE_FROM_MS,
	HOLIDAYS_KNOWN_THROUGH,
	isChinaHoliday,
	isPeakAt,
	PEAK_MULTIPLIER,
	PEAK_WINDOWS_UTC,
	priceMultiplierAt,
	WEEKEND_OFFPEAK_FROM_MS,
} from "../stats/core/prices/deepseek-peak";

const MS_MIN = 60_000;
const MS_HOUR = 60 * MS_MIN;

export type Phase = "pre-launch" | "peak" | "off-peak";

export interface PeakState {
	phase: Phase;
	/** ms until `phase` changes to `next` */
	msUntilChange: number;
	/** what the phase becomes at the transition */
	next: "peak" | "off-peak";
	/** price multiplier vs off-peak: 2 during peak, 1 otherwise */
	multiplier: number;
}

/**
 * Current pricing phase and the exact time until it flips.
 *
 * Before the effective date the V4 rate card is flat, so the honest answer is
 * "not yet" plus a countdown — reporting "off-peak" then would be a claim about
 * a discount that does not exist yet.
 */
export function computeState(now: Date = new Date()): PeakState {
	const nowMs = now.getTime();

	if (nowMs < EFFECTIVE_FROM_MS) {
		return {
			phase: "pre-launch",
			msUntilChange: EFFECTIVE_FROM_MS - nowMs,
			// 16:00 UTC falls outside both windows, so the scheme opens off-peak.
			next: isPeakAt(new Date(EFFECTIVE_FROM_MS)) ? "peak" : "off-peak",
			multiplier: 1,
		};
	}

	const peak = isPeakAt(now);
	// every boundary is on the hour, so scan forward until the phase flips
	let nextMs = Math.floor(now.getTime() / MS_HOUR) * MS_HOUR + MS_HOUR;
	while (isPeakAt(new Date(nextMs)) === peak) {
		nextMs += MS_HOUR;
	}

	return {
		phase: peak ? "peak" : "off-peak",
		msUntilChange: nextMs - now.getTime(),
		next: peak ? "off-peak" : "peak",
		multiplier: peak ? PEAK_MULTIPLIER : 1,
	};
}

/** compact duration: "2d 3h", "11h 48m", "47m", "<1m". */
export function formatDuration(ms: number): string {
	if (ms <= 0) return "now";
	const totalMin = Math.floor(ms / MS_MIN);
	if (totalMin < 1) return "<1m";
	if (totalMin >= 1440) {
		const d = Math.floor(totalMin / 1440);
		const h = Math.floor((totalMin % 1440) / 60);
		return h > 0 ? `${d}d ${h}h` : `${d}d`;
	}
	const h = Math.floor(totalMin / 60);
	const m = totalMin % 60;
	if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
	return `${m}m`;
}

/** one-line status for the editor border. */
export function renderLabel(state: PeakState): string {
	const left = formatDuration(state.msUntilChange);
	switch (state.phase) {
		case "pre-launch":
			return `ds flat · ${left}`;
		case "peak":
			return `◆ ds PEAK 2× · ${left} left`;
		case "off-peak":
			return `◇ ds off-peak · ${left} left`;
	}
}

/** theme color key for the label, given whether DeepSeek is in use (main model or a live sub-agent); undefined is plain text. */
export function labelColor(state: PeakState, inUse: boolean): "warning" | "error" | undefined {
	if (state.phase === "pre-launch" || state.phase === "off-peak") return undefined;
	// peak while actually running deepseek is the case worth shouting about
	return inUse ? "error" : "warning";
}

/** $ per 1M tokens off-peak (V4.1 Flash). peak = 2× off-peak. */
export const PRICES = {
	flash: { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 },
} as const;

/**
 * Format a UTC hour as a local wall-clock time, using the runtime's own
 * timezone. Deliberately not hardcoded to IST(+5:30): a hardcoded offset is
 * wrong the moment the laptop is somewhere else, and Intl already knows.
 * "en-US" is explicit because toLocaleTimeString otherwise follows the SYSTEM
 * locale (en-IN here), which formats differently.
 */
export function utcHourToLocal(hourUtc: number, ref: Date = new Date(), timeZone?: string): string {
	const d = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), ref.getUTCDate(), hourUtc, 0, 0));
	return hourFormat(timeZone).format(d);
}

// toLocaleTimeString builds a fresh Intl formatter on every call (~2 ms each); the clock is
// redrawn every few seconds, so the formatters are made once.
const hourFormats = new Map<string, Intl.DateTimeFormat>();
function hourFormat(timeZone?: string): Intl.DateTimeFormat {
	const key = timeZone ?? "";
	let format = hourFormats.get(key);
	if (!format) {
		format = new Intl.DateTimeFormat("en-US", {
			hour: "2-digit",
			minute: "2-digit",
			hour12: false,
			...(timeZone ? { timeZone } : {}),
		});
		hourFormats.set(key, format);
	}
	return format;
}

const clockFormats = new Map<string, Intl.DateTimeFormat>();
function clockFormat(timeZone?: string): Intl.DateTimeFormat {
	const key = timeZone ?? "";
	let format = clockFormats.get(key);
	if (!format) {
		format = new Intl.DateTimeFormat("en-US", {
			hour: "numeric",
			minute: "2-digit",
			hour12: true,
			...(timeZone ? { timeZone } : {}),
		});
		clockFormats.set(key, format);
	}
	return format;
}

/**
 * Local wall-clock time for the border, e.g. "7:02" — 12-hour, no leading zero,
 * and the AM/PM stripped: at a glance you already know whether it is morning.
 *
 * The meridiem is removed rather than never requested because Intl has no
 * "12-hour without meridiem" option — `hour12: false` would give "19:02", which
 * is a different clock, not the same one with less text. Modern ICU separates
 * the time from AM/PM with U+202F (narrow no-break space), not a plain space,
 * so the strip must not assume ASCII — `\s` covers both.
 */
export function formatClock(now: Date = new Date(), timeZone?: string): string {
	const s = clockFormat(timeZone).format(now);
	return s.replace(/[\s\u202f]*[AP]\.?M\.?$/i, "").trim();
}

/** peak windows expressed in local wall-clock time, e.g. "06:30-09:30". */
export function localPeakWindows(ref: Date = new Date(), timeZone?: string): string[] {
	return PEAK_WINDOWS_UTC.map(
		([s, e]) => `${utcHourToLocal(s, ref, timeZone)}–${utcHourToLocal(e, ref, timeZone)}`,
	);
}
