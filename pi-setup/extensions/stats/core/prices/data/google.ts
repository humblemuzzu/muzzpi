import type { Rates, VendorPrices } from "../types";

/** Gemini bills thinking as output and charges nothing to write its implicit cache: a written token is plain input. */
const card = (input: number, output: number, cacheRead: number): Rates => ({
	input,
	output,
	cacheRead,
	cacheWrite5m: input,
	cacheWrite1h: input,
});

const CHANGELOG = "https://ai.google.dev/gemini-api/docs/changelog";

export const GOOGLE: VendorPrices = {
	vendor: "google",
	url: "https://ai.google.dev/gemini-api/docs/pricing",
	checked: "2026-12-05",
	models: [
		{ id: "gemini-4-neon", periods: [{ rates: card(3, 15, 0.15) }] },
		{ id: "gemini-4-hydrogen", periods: [{ rates: card(1.5, 7.5, 0.075) }] },
		{
			id: "gemini-4-carbon",
			source: CHANGELOG,
			quotes: ["ended on November 30, 2026"],
			periods: [
				{ to: "2026-12-01T00:00:00Z", rates: card(2, 10, 0.1) },
				{ from: "2026-12-01T00:00:00Z", rates: card(4, 20, 0.2) },
			],
		},
		{
			id: "gemini-4-argon",
			source: CHANGELOG,
			periods: [
				{ to: "2026-12-01T00:00:00Z", rates: card(2, 10, 0.1) },
				{ from: "2026-12-01T00:00:00Z", rates: card(4, 20, 0.2) },
			],
		},
		{
			id: "gemini-3.8-flash",
			periods: [
				{ to: "2027-01-01T00:00:00Z", rates: card(0.75, 3.75, 0.075) },
				{ from: "2027-01-01T00:00:00Z", rates: card(1.5, 7.5, 0.15) },
			],
		},
		{
			id: "gemini-3.6-flash",
			periods: [
				{ to: "2027-01-01T00:00:00Z", rates: card(0.75, 3.75, 0.075) },
				{ from: "2027-01-01T00:00:00Z", rates: card(1.5, 7.5, 0.15) },
			],
		},
		{
			id: "gemini-3.1-pro-preview",
			aliases: ["gemini-3.1-pro-preview-customtools"],
			periods: [{ rates: card(2, 12, 0.2), tiers: [{ fromPrompt: 200_001, ...card(4, 18, 0.4) }] }],
		},
		{
			id: "gemini-3-pro-preview",
			aliases: ["gemini-3-pro"],
			source: "https://web.archive.org/web/2026/https://ai.google.dev/gemini-api/docs/pricing",
			periods: [{ rates: card(2, 12, 0.2), tiers: [{ fromPrompt: 200_001, ...card(4, 18, 0.4) }] }],
		},
		{ id: "gemini-3-flash-preview", periods: [{ rates: card(0.5, 3, 0.05) }] },
		{ id: "gemini-2.5-flash-lite", periods: [{ rates: card(0.1, 0.4, 0.01) }] },
	],
};
