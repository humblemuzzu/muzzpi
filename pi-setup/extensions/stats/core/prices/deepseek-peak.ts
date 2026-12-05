/**
 * DeepSeek's peak pricing (https://api-docs.deepseek.com/quick_start/pricing): peak rates are twice off-peak,
 * peak hours are 01:00–04:00 and 06:00–10:00 UTC Monday to Friday, and Chinese public holidays are off-peak in
 * full. The windows are hour-aligned and half-open.
 */

export const PEAK_WINDOWS_UTC: ReadonlyArray<readonly [number, number]> = [
	[1, 4],
	[6, 10],
];

/** 16:00 UTC, Aug 16 2026: before it the V4 rate card was flat. */
export const EFFECTIVE_FROM_MS = Date.UTC(2026, 7, 16, 16, 0, 0, 0);

/** 00:00 Beijing, Sun Aug 23 2026: from here weekends and holidays are off-peak all day. */
export const WEEKEND_OFFPEAK_FROM_MS = Date.UTC(2026, 7, 22, 16, 0, 0, 0);

export const PEAK_MULTIPLIER = 2;

const MS_HOUR = 3_600_000;
const BEIJING_OFFSET_MS = 8 * MS_HOUR;

/**
 * China's public-holiday rest days as Beijing dates, from the State Council's notices of 2025-11-04 (2026) and
 * 2026-11-05 (2027). Each November the next year's notice must be added, or its holidays read as peak.
 */
export const CHINA_HOLIDAYS: ReadonlyArray<readonly [first: string, last: string]> = [
	["2026-01-01", "2026-01-03"],
	["2026-02-15", "2026-02-23"],
	["2026-04-04", "2026-04-06"],
	["2026-05-01", "2026-05-05"],
	["2026-06-19", "2026-06-21"],
	["2026-09-25", "2026-09-27"],
	["2026-10-01", "2026-10-07"],
	["2027-01-01", "2027-01-03"],
	["2027-02-05", "2027-02-13"],
	["2027-04-03", "2027-04-05"],
	["2027-05-01", "2027-05-05"],
	["2027-06-09", "2027-06-09"],
	["2027-09-15", "2027-09-15"],
	["2027-10-01", "2027-10-07"],
];

/** The last year whose holidays are listed; past it, holidays cannot be told from workdays. */
export const HOLIDAYS_KNOWN_THROUGH = 2027;

function beijingDate(ms: number): Date {
	return new Date(ms + BEIJING_OFFSET_MS);
}

export function isChinaHoliday(at: Date): boolean {
	const date = beijingDate(at.getTime()).toISOString().slice(0, 10);
	return CHINA_HOLIDAYS.some(([first, last]) => date >= first && date <= last);
}

function isBeijingWeekend(at: Date): boolean {
	const day = beijingDate(at.getTime()).getUTCDay();
	return day === 0 || day === 6;
}

export function isPeakAt(at: Date): boolean {
	if (at.getTime() >= WEEKEND_OFFPEAK_FROM_MS && (isBeijingWeekend(at) || isChinaHoliday(at))) return false;
	const msOfDay = at.getTime() - Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
	return PEAK_WINDOWS_UTC.some(([start, end]) => msOfDay >= start * MS_HOUR && msOfDay < end * MS_HOUR);
}

/** The multiple of off-peak rates a request made at `at` is billed at: flat before the scheme began. */
export function priceMultiplierAt(at: Date): number {
	return at.getTime() >= EFFECTIVE_FROM_MS && isPeakAt(at) ? PEAK_MULTIPLIER : 1;
}
