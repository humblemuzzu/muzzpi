import type { PricePeriod, Rates, VendorPrices } from "../types";

/** xAI charges nothing to write its cache: a written token is plain input. */
const card = (input: number, output: number, cacheRead: number): Rates => ({
	input,
	output,
	cacheRead,
	cacheWrite5m: input,
	cacheWrite1h: input,
});

/** "Long context ≥ 200k tokens": the long rates bill all tokens of a request whose prompt reaches 200k. */
const withLongContext = (short: Rates, long: Rates): PricePeriod => ({
	rates: short,
	tiers: [{ fromPrompt: 200_000, ...long }],
});

export const XAI: VendorPrices = {
	vendor: "xai",
	url: "https://docs.grok.com/developers/pricing",
	checked: "2026-12-05",
	webSearchUsd: 0.005,
	usOnlyMultiplier: 1.1,
	models: [
		{ id: "grok-4.7", periods: [withLongContext(card(2, 6, 0.5), card(4, 12, 1))] },
		{ id: "grok-4.6", periods: [withLongContext(card(2, 6, 0.5), card(4, 12, 1))] },
		{ id: "grok-4.5", periods: [withLongContext(card(2, 6, 0.3), card(4, 12, 0.6))] },
		{ id: "grok-4.3", periods: [withLongContext(card(1.25, 2.5, 0.2), card(2.5, 5, 0.4))] },
		{
			id: "grok-4.20-0309-reasoning",
			aliases: ["grok-4.20-0309-non-reasoning", "grok-4.20-multi-agent-0309"],
			periods: [withLongContext(card(1.25, 2.5, 0.2), card(2.5, 5, 0.4))],
		},
	],
};
