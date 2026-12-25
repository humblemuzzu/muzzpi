import type { UsageCall } from "./core/call";
import { PriceBook } from "./core/prices/book";
import { CURATED } from "./core/prices/data";
import { bundledCatalog, PRICES_VERSION as CATALOG_VERSION } from "./core/prices/snapshot";
import type { CuratedModel, VendorPrices } from "./core/prices/types";
import { type Cost, modelKey, type ToolCall, type Turn, UNKNOWN_MODEL } from "./record";

/**
 * Prices come from Broski's shared stats core (`core/`, see sync-core.ts): each vendor's own pricing page, dated,
 * then the LiteLLM and models.dev catalogs bundled with it. A model none of them lists is unpriced, never guessed.
 * Google's gemini-helium card and Anthropic's claude-sonnet-5-6 card are added here until the shared core carries
 * them; the helium rates match gemini-4-hydrogen.
 */

const HELIUM: CuratedModel = {
	id: "gemini-4-helium",
	aliases: ["gemini-helium"],
	periods: [{ rates: { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite5m: 1.5, cacheWrite1h: 1.5 } }],
};

const SONNET_5_6: CuratedModel = {
	id: "claude-sonnet-5-6",
	periods: [{ rates: { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5, cacheWrite1h: 4 } }],
};

const CURATED_WITH_LOCAL: readonly VendorPrices[] = CURATED.map((vendor) => {
	if (vendor.vendor === "google") return { ...vendor, models: [...vendor.models, HELIUM] };
	if (vendor.vendor === "anthropic") return { ...vendor, models: [...vendor.models, SONNET_5_6] };
	return vendor;
});

/** Changes with the extra cards too, so a ledger priced before they existed is read again. */
export const PRICES_VERSION = `${CATALOG_VERSION}+google-gemini-helium:1.5/7.5/0.075+anthropic-claude-sonnet-5-6:2/10/0.1`;

export { PriceBook };

let book: PriceBook | undefined;

export function priceBook(): PriceBook {
	book ??= new PriceBook(CURATED_WITH_LOCAL, bundledCatalog());
	return book;
}

export interface Priced {
	cost: Cost;
	/** The cost is the book's price, not the figure the harness recorded. */
	estimated: boolean;
	/** Tokens with no recorded cost and no price. */
	unpriced: boolean;
}

/** Web-search fees are in `total` only: the parts are token buckets. */
export function priceCall(prices: PriceBook, call: UsageCall): Priced {
	const p = prices.price(call);
	const { input, output, cacheRead, cacheWrite, total } = p.cost;
	return {
		cost: { input, output, cacheRead, cacheWrite, total },
		estimated: p.source === "official" || p.source === "catalog",
		unpriced: p.source === "unpriced",
	};
}

/** The record turn for a priced call; `calls` are the tool calls the same response made. */
export function callTurn(call: UsageCall, priced: Priced, calls: ToolCall[] = []): Turn {
	const t = call.tokens;
	return {
		ms: call.ms,
		model: call.model ? modelKey(call.provider, call.model) : UNKNOWN_MODEL,
		thinking: call.effort ?? "unknown",
		input: t.input,
		output: t.output,
		cacheRead: t.cacheRead,
		cacheWrite: t.cacheWrite,
		cacheWrite1h: t.cacheWrite1h,
		reasoning: t.reasoning,
		...priced,
		durationMs: call.durationMs,
		stop: call.error ? "error" : call.aborted ? "aborted" : undefined,
		calls,
	};
}
