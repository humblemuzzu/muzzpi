import { priceMultiplierAt } from "../deepseek-peak";
import type { Rates, VendorPrices } from "../types";

/** Off-peak rates; DeepSeek charges nothing to write its cache, so a written token is a cache miss. */
const card = (cacheMiss: number, output: number, cacheHit: number): Rates => ({
	input: cacheMiss,
	output,
	cacheRead: cacheHit,
	cacheWrite5m: cacheMiss,
	cacheWrite1h: cacheMiss,
});

export const DEEPSEEK: VendorPrices = {
	vendor: "deepseek",
	url: "https://api-docs.deepseek.com/quick_start/pricing",
	checked: "2026-12-05",
	timeMultiplier: (ms) => priceMultiplierAt(new Date(ms)),
	models: [
		{
			id: "deepseek-flash",
			aliases: ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp", "deepseek-v4.1-flash"],
			quotes: ["The legacy names `deepseek-v4-flash` and `deepseek-v4-flash-vision-exp` are still accepted"],
			periods: [{ rates: card(0.15, 0.6, 0.003) }],
		},
		{ id: "deepseek-v4-pro", periods: [{ rates: card(0.66, 1.98, 0.022) }] },
	],
};
