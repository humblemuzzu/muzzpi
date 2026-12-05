import type { Rates, VendorPrices } from "../types";

/** GPT-6 prices two cache writes: a 30-minute one (the short write) and a 12-hour one (the long write). */
const card = (input: number, output: number, cacheRead: number, write30m: number, write12h: number): Rates => ({
	input,
	output,
	cacheRead,
	cacheWrite5m: write30m,
	cacheWrite1h: write12h,
});

/** "Ultrafast costs 3 times the Standard rate through February 28, 2027, and 6 times the Standard rate starting March 1, 2027 (Pacific time)." */
const GPT_62_ULTRAFAST_6X = "2027-03-01T08:00:00Z";

export const OPENAI: VendorPrices = {
	vendor: "openai",
	url: "https://developers.openai.com/api/docs/pricing",
	checked: "2026-12-05",
	models: [
		{
			id: "gpt-6.2-astra",
			quotes: ["Ultrafast costs 3 times the Standard rate through February 28, 2027"],
			periods: [
				{
					to: GPT_62_ULTRAFAST_6X,
					rates: card(8, 40, 0.4, 10, 20),
					fast: card(16, 80, 0.8, 20, 40),
					ultrafast: card(24, 120, 1.2, 30, 60),
				},
				{
					from: GPT_62_ULTRAFAST_6X,
					rates: card(8, 40, 0.4, 10, 20),
					fast: card(16, 80, 0.8, 20, 40),
					ultrafast: card(48, 240, 2.4, 60, 120),
				},
			],
		},
		{
			id: "gpt-6.2-sol",
			periods: [
				{
					to: GPT_62_ULTRAFAST_6X,
					rates: card(2, 10, 0.1, 2.5, 5),
					fast: card(4, 20, 0.2, 5, 10),
					ultrafast: card(6, 30, 0.3, 7.5, 15),
				},
				{
					from: GPT_62_ULTRAFAST_6X,
					rates: card(2, 10, 0.1, 2.5, 5),
					fast: card(4, 20, 0.2, 5, 10),
					ultrafast: card(12, 60, 0.6, 15, 30),
				},
			],
		},
		{
			id: "gpt-6-astra",
			periods: [
				{
					rates: card(10, 50, 1, 12.5, 25),
					fast: card(20, 100, 2, 25, 50),
					ultrafast: card(60, 300, 6, 75, 150),
					flex: card(5, 25, 0.5, 6.25, 12.5),
				},
			],
		},
		{
			id: "gpt-6.1-sol",
			periods: [
				{
					rates: card(2, 10, 0.1, 2.5, 5),
					fast: card(4, 20, 0.2, 5, 10),
					ultrafast: card(12, 60, 0.6, 15, 30),
					flex: card(1, 5, 0.05, 1.25, 2.5),
				},
			],
		},
	],
};
