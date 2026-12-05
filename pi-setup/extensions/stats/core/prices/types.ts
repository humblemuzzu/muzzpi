/** USD per million tokens. `cacheWrite5m` is the vendor's short-lived write; `cacheWrite1h` its long-lived one. */
export interface Rates {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite5m: number;
	readonly cacheWrite1h: number;
}

/** Rates a request pays on all its tokens once its prompt reaches `fromPrompt` tokens. */
export interface Tier extends Rates {
	readonly fromPrompt: number;
}

/** Rates that replace the standard ones for a request served at another speed. */
export interface SpeedRates {
	readonly fast?: Rates;
	readonly ultrafast?: Rates;
	readonly flex?: Rates;
}

/**
 * Prices in force from `from` (inclusive) to `to` (exclusive), both ISO instants in UTC; an absent bound is
 * open.
 */
export interface PricePeriod extends SpeedRates {
	readonly from?: string;
	readonly to?: string;
	readonly rates: Rates;
	readonly tiers?: readonly Tier[];
}

/** A model priced from its vendor's own pricing page. */
export interface CuratedModel {
	readonly id: string;
	readonly aliases?: readonly string[];
	readonly periods: readonly PricePeriod[];
	/** The page the numbers were read from, when it is not the vendor's main pricing page. */
	readonly source?: string;
	/** Exact text on a source page the verifier expects to still find. */
	readonly quotes?: readonly string[];
}

export interface VendorPrices {
	readonly vendor: string;
	readonly url: string;
	/** The date the numbers were last read off `url`. */
	readonly checked: string;
	readonly models: readonly CuratedModel[];
	/** Per request of the vendor's web search tool. */
	readonly webSearchUsd?: number;
	/** Applied to every token price of a request the vendor ran in the US only. */
	readonly usOnlyMultiplier?: number;
	/** Applied to every token price at the given instant (DeepSeek's peak hours). */
	readonly timeMultiplier?: (ms: number) => number;
}

/** A price card from a public catalog (LiteLLM, models.dev). Missing cache prices are missing, not zero. */
export interface CatalogCard {
	readonly input: number;
	readonly output: number;
	readonly cacheRead?: number;
	readonly cacheWrite5m?: number;
	readonly cacheWrite1h?: number;
	readonly tiers?: readonly CatalogTier[];
	/** Priority processing (OpenAI's and Google's fast lane) and flex processing. */
	readonly fast?: CatalogSpeed;
	readonly flex?: CatalogSpeed;
}

export interface CatalogSpeed {
	readonly input: number;
	readonly output: number;
	readonly cacheRead?: number;
}

export interface CatalogTier {
	readonly fromPrompt: number;
	readonly input: number;
	readonly output: number;
	readonly cacheRead?: number;
	readonly cacheWrite5m?: number;
	readonly cacheWrite1h?: number;
}

/** Where a price came from: the vendor's own page, a public catalog, or the rule that the model is free. */
export type PriceLevel = "official" | "catalog" | "free";

export interface ResolvedPrice {
	readonly vendor: string;
	readonly id: string;
	readonly level: PriceLevel;
	readonly rates: Rates;
	readonly tiers: readonly Tier[];
	readonly speeds: SpeedRates;
	readonly webSearchUsd: number;
	readonly usOnlyMultiplier: number;
	readonly timeMultiplier: number;
	/** Changes whenever anything above does, so a stored estimate can tell it is stale. */
	readonly sig: string;
}

export interface CostParts {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	/** Per-request tool fees (web search). */
	readonly fees: number;
	readonly total: number;
}

/**
 * `stored`: the agent's own recorded cost. `official` / `catalog`: computed from that price level. `free`: a
 * model that costs nothing. `unpriced`: tokens with no price and no recorded cost.
 */
export type CostSource = "stored" | "official" | "catalog" | "free" | "unpriced";

export interface PricedCall {
	readonly cost: CostParts;
	readonly source: CostSource;
	/** The vendor and model id the call groups under: the priced id, or the cleaned id of an unpriced model. */
	readonly vendor: string;
	readonly model: string;
	/** The prompt-size tier the request was priced at; 0 for the base rates. */
	readonly tierFrom: number;
	/** What cache reads saved against paying the input rate, less what cache writes cost above it; never negative. */
	readonly cacheSavings: number;
	/** What fast speed cost above the same request at standard speed. */
	readonly speedPremium: number;
	readonly sig: string;
}
