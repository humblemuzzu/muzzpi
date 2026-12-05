import type { UsageCall } from "./core/call";
import { PriceBook } from "./core/prices/book";
import { CURATED } from "./core/prices/data";
import { bundledCatalog, PRICES_VERSION } from "./core/prices/snapshot";
import { type Cost, modelKey, type ToolCall, type Turn, UNKNOWN_MODEL } from "./record";

/**
 * Prices come from Broski's shared stats core (`core/`, see sync-core.ts): each vendor's own pricing page, dated,
 * then the LiteLLM and models.dev catalogs bundled with it. A model none of them lists is unpriced, never guessed.
 */

export { PriceBook, PRICES_VERSION };

let book: PriceBook | undefined;

export function priceBook(): PriceBook {
	book ??= new PriceBook(CURATED, bundledCatalog());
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
