import { describe, expect, test } from "bun:test";
import {
	badgeParts,
	createBoostChecker,
	fetchBoostStatus,
	formatTimeLeft,
	runningWindow,
	ultraFastBadge,
} from "./ultrafast";

const NOW = 1_700_000_000_000;

function reply(status: number, body: unknown = "", headers: Record<string, string> = {}): Response {
	return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
}

describe("Ultra-fast boost status", () => {
	test("runningWindow shifts server times by readTime skew and ignores expired windows", () => {
		const body = {
			featureAvailable: true,
			readTime: new Date(NOW - 5_000).toISOString(),
			activeWindow: { startTime: new Date(NOW - 65_000).toISOString(), endTime: new Date(NOW + 3_600_000).toISOString() },
		};
		expect(runningWindow(body, NOW)).toEqual({ start: NOW - 60_000, end: NOW + 3_605_000 });
		expect(runningWindow({ featureAvailable: false, activeWindow: body.activeWindow }, NOW)).toBeNull();
		expect(
			runningWindow({ feature_available: true, active_window: { start_time: NOW - 10_000, end_time: NOW - 1_000 } }, NOW),
		).toBeNull();
		expect(runningWindow(null, NOW)).toBeNull();
	});

	test("the badge shows the share of the window left and its time", () => {
		expect(formatTimeLeft(45 * 60_000)).toBe("45m");
		expect(formatTimeLeft(5 * 3_600_000)).toBe("5h 00m");
		const parts = badgeParts({ active: true, activatedAt: NOW - 3_600_000, expiresAt: NOW + 3_600_000 }, NOW);
		expect(parts).toEqual({ share: "50%", left: "1h 00m" });
		expect(ultraFastBadge(parts)).toBe("ϟ Ultra-fast 50%, 1h 00m left");
		expect(ultraFastBadge(badgeParts({ active: true, activatedAt: null, expiresAt: NOW + 3_600_000 }, NOW))).toBe(
			"ϟ Ultra-fast 1h 00m left",
		);
		expect(ultraFastBadge(badgeParts(null, NOW))).toBeUndefined();
	});

	test("fetchBoostStatus verifies the key once, caches the account, and maps answers", async () => {
		const calls: string[] = [];
		const fetchFn = (async (url: string | URL | Request) => {
			calls.push(String(url));
			if (String(url).endsWith("/verifyApiKey")) return reply(200, "", { "x-fireworks-account-id": "accounts/acct-9" });
			if (String(url).endsWith("/nexusUltrafastStatus")) {
				return reply(200, {
					featureAvailable: true,
					activeWindow: { startTime: NOW - 1_000, endTime: NOW + 2_000 },
				});
			}
			return reply(404);
		}) as typeof fetch;
		const cache = {};
		const status = await fetchBoostStatus({ key: "fw_key", now: NOW, fetchFn, cache });
		expect(status).toEqual({ active: true, activatedAt: NOW - 1_000, expiresAt: NOW + 2_000 });
		expect(calls).toEqual([
			"https://api.fireworks.ai/verifyApiKey",
			"https://api.fireworks.ai/v1/accounts/acct-9/nexusUltrafastStatus",
		]);
		await fetchBoostStatus({ key: "fw_key", now: NOW, fetchFn, cache });
		expect(calls).toHaveLength(3);
		expect(calls[2]).toContain("/nexusUltrafastStatus");
	});

	test("fetchBoostStatus keeps the last status on server trouble and clears on a definite no", async () => {
		const unavail = (async () => reply(503)) as unknown as typeof fetch;
		expect(await fetchBoostStatus({ key: "fw_key", now: NOW, fetchFn: unavail })).toBeNull();
		const refused = (async (url: string | URL | Request) =>
			String(url).endsWith("/verifyApiKey")
				? reply(200, "", { "x-fireworks-account-id": "acct-1" })
				: reply(412)) as unknown as typeof fetch;
		expect(await fetchBoostStatus({ key: "fw_key", now: NOW, fetchFn: refused })).toEqual({
			active: false,
			activatedAt: null,
			expiresAt: null,
		});
		expect(await fetchBoostStatus({ key: "not-a-key", now: NOW, fetchFn: refused })).toBeNull();
	});

	test("the checker polls at most once per interval and survives a throwing check", async () => {
		let ticked = 0;
		const seen: unknown[] = [];
		const checker = createBoostChecker({
			now: () => NOW,
			check: async () => {
				ticked++;
				if (ticked === 1) throw new Error("boom");
				return { active: false, activatedAt: null, expiresAt: null };
			},
			onStatus: (status) => seen.push(status),
		});
		checker.tick();
		await Bun.sleep(1);
		expect(ticked).toBe(1);
		checker.tick();
		await Bun.sleep(1);
		expect(ticked).toBe(1);
	});
});
