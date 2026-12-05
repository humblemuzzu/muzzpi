import type { Rates, Tier, VendorPrices } from "../types";

const rates = (
	input: number,
	output: number,
	cacheRead: number,
	cacheWrite5m: number,
	cacheWrite1h: number,
): Rates => ({
	input,
	output,
	cacheRead,
	cacheWrite5m,
	cacheWrite1h,
});

/** Cache writes are 1.25x (5 minutes) and 2x (1 hour) of the input price; reads are priced per model. */
const card = (input: number, output: number, cacheRead: number): Rates =>
	rates(input, output, cacheRead, input * 1.25, input * 2);

/** The 1M-context beta premium: requests over 200k prompt tokens paid it on all their tokens. */
const over200k = (input: number, output: number, cacheRead: number): Tier => ({
	fromPrompt: 200_001,
	...card(input, output, cacheRead),
});

const RETIRED = "https://web.archive.org/web/2026/https://platform.claude.com/docs/en/about-claude/pricing";

export const ANTHROPIC: VendorPrices = {
	vendor: "anthropic",
	url: "https://platform.claude.com/docs/en/about-claude/pricing",
	checked: "2026-12-05",
	webSearchUsd: 0.01,
	usOnlyMultiplier: 1.1,
	models: [
		{ id: "claude-fable-5-2", periods: [{ rates: card(8, 40, 0.2), fast: card(16, 80, 0.4) }] },
		{ id: "claude-mythos-5-2", periods: [{ rates: card(8, 40, 0.2), fast: card(16, 80, 0.4) }] },
		{ id: "claude-fable-5-1", periods: [{ rates: card(10, 50, 0.25) }] },
		{ id: "claude-mythos-5-1", periods: [{ rates: card(10, 50, 0.25) }] },
		{ id: "claude-fable-5", periods: [{ rates: card(10, 50, 1) }] },
		{ id: "claude-mythos-5", periods: [{ rates: card(10, 50, 1) }] },
		{ id: "claude-opus-5-5", periods: [{ rates: card(4, 20, 0.2), fast: card(8, 40, 0.4) }] },
		{ id: "claude-opus-5", periods: [{ rates: card(5, 25, 0.5), fast: card(10, 50, 1) }] },
		{
			id: "claude-sonnet-5-5",
			source: "https://platform.claude.com/docs/en/release-notes/overview",
			quotes: ["lowered the price of prompt cache reads on Claude Sonnet 5.5 from $0.20 USD to $0.10 USD"],
			periods: [
				{ to: "2026-10-07T00:00:00Z", rates: card(2, 10, 0.2) },
				{ from: "2026-10-07T00:00:00Z", rates: card(2, 10, 0.1) },
			],
		},
		{
			id: "claude-haiku-5-5",
			periods: [{ rates: card(0.1, 0.5, 0.01), tiers: [{ fromPrompt: 100_001, ...card(0.5, 2.5, 0.05) }] }],
		},
		{ id: "claude-sonnet-5", periods: [{ rates: card(2, 10, 0.2) }] },
		{ id: "claude-opus-4-8", periods: [{ rates: card(5, 25, 0.5) }] },
		{ id: "claude-opus-4-7", periods: [{ rates: card(5, 25, 0.5), fast: card(30, 150, 3) }] },
		{
			id: "claude-opus-4-6",
			source: "https://platform.claude.com/docs/en/release-notes/overview",
			quotes: [
				"The 1M token context window is out of beta for Claude Opus 4.6 and Sonnet 4.6, at standard pricing.",
				"We’ve removed fast mode for Claude Opus 4.6.",
			],
			periods: [
				{ to: "2026-03-13T00:00:00Z", rates: card(5, 25, 0.5), tiers: [over200k(10, 37.5, 1)], fast: card(30, 150, 3) },
				{ from: "2026-03-13T00:00:00Z", to: "2026-06-29T00:00:00Z", rates: card(5, 25, 0.5), fast: card(30, 150, 3) },
				{ from: "2026-06-29T00:00:00Z", rates: card(5, 25, 0.5) },
			],
		},
		{
			id: "claude-sonnet-4-6",
			periods: [
				{ to: "2026-03-13T00:00:00Z", rates: card(3, 15, 0.3), tiers: [over200k(6, 22.5, 0.6)] },
				{ from: "2026-03-13T00:00:00Z", rates: card(3, 15, 0.3) },
			],
		},
		{ id: "claude-opus-4-5", periods: [{ rates: card(5, 25, 0.5) }] },
		{ id: "claude-haiku-4-5", periods: [{ rates: card(1, 5, 0.1) }] },
		{
			id: "claude-sonnet-4-5",
			quotes: [
				"We’ve retired the 1M token context window beta (`context-1m-2025-08-07`) for Claude Sonnet 4.5 and Claude Sonnet 4.",
			],
			source: "https://platform.claude.com/docs/en/release-notes/overview",
			periods: [
				{ to: "2026-04-30T00:00:00Z", rates: card(3, 15, 0.3), tiers: [over200k(6, 22.5, 0.6)] },
				{ from: "2026-04-30T00:00:00Z", rates: card(3, 15, 0.3) },
			],
		},
		{
			id: "claude-sonnet-4",
			aliases: ["claude-sonnet-4-0"],
			periods: [
				{ to: "2026-04-30T00:00:00Z", rates: card(3, 15, 0.3), tiers: [over200k(6, 22.5, 0.6)] },
				{ from: "2026-04-30T00:00:00Z", rates: card(3, 15, 0.3) },
			],
		},
		{ id: "claude-opus-4-1", periods: [{ rates: card(15, 75, 1.5) }] },
		{ id: "claude-opus-4", aliases: ["claude-opus-4-0"], periods: [{ rates: card(15, 75, 1.5) }] },
		{
			id: "claude-3-7-sonnet",
			aliases: ["claude-3-7-sonnet-latest"],
			source: RETIRED,
			periods: [{ rates: card(3, 15, 0.3) }],
		},
		{
			id: "claude-3-5-sonnet",
			aliases: ["claude-3-5-sonnet-latest"],
			source: RETIRED,
			periods: [{ rates: card(3, 15, 0.3) }],
		},
		{
			id: "claude-3-5-haiku",
			aliases: ["claude-3-5-haiku-latest"],
			source: RETIRED,
			periods: [
				{ to: "2024-12-05T00:00:00Z", rates: card(1, 5, 0.1) },
				{ from: "2024-12-05T00:00:00Z", rates: card(0.8, 4, 0.08) },
			],
		},
		{
			id: "claude-3-opus",
			aliases: ["claude-3-opus-latest"],
			source: RETIRED,
			periods: [{ rates: card(15, 75, 1.5) }],
		},
		{ id: "claude-3-sonnet", source: RETIRED, periods: [{ rates: card(3, 15, 0.3) }] },
		{ id: "claude-3-haiku", source: RETIRED, periods: [{ rates: rates(0.25, 1.25, 0.03, 0.3, 0.5) }] },
	],
};
