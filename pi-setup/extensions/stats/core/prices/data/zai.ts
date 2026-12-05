import type { Rates, VendorPrices } from "../types";

/** Z.ai prices cached input and leaves cache storage free: a written token is plain input. */
const card = (input: number, output: number, cacheRead: number): Rates => ({
	input,
	output,
	cacheRead,
	cacheWrite5m: input,
	cacheWrite1h: input,
});

const FREE = card(0, 0, 0);

export const ZAI: VendorPrices = {
	vendor: "zai",
	url: "https://docs.z.ai/guides/overview/pricing",
	checked: "2026-12-05",
	models: [
		{ id: "glm-5.3", periods: [{ rates: card(1.4, 4.4, 0.26) }] },
		{ id: "glm-5.3-flash", periods: [{ rates: card(0.15, 0.5, 0.03) }] },
		{ id: "glm-5.2", periods: [{ rates: card(1.4, 4.4, 0.26) }] },
		{ id: "glm-5.1", periods: [{ rates: card(1.4, 4.4, 0.26) }] },
		{ id: "glm-5", periods: [{ rates: card(1, 3.2, 0.2) }] },
		{ id: "glm-4.7", periods: [{ rates: card(0.6, 2.2, 0.11) }] },
		{ id: "glm-4.6", periods: [{ rates: card(0.6, 2.2, 0.11) }] },
		{ id: "glm-4.5", periods: [{ rates: card(0.6, 2.2, 0.11) }] },
		{ id: "glm-4.7-flashx", periods: [{ rates: card(0.07, 0.4, 0.01) }] },
		{ id: "glm-4.5-x", periods: [{ rates: card(2.2, 8.9, 0.45) }] },
		{ id: "glm-4.5-air", periods: [{ rates: card(0.2, 1.1, 0.03) }] },
		{ id: "glm-4.5-airx", periods: [{ rates: card(1.1, 4.5, 0.22) }] },
		{ id: "glm-4.7-flash", periods: [{ rates: FREE }] },
		{ id: "glm-4.5-flash", periods: [{ rates: FREE }] },
	],
};
