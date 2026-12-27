import { createHash } from "node:crypto";
import type { UsageCall } from "./core/call";
import { PriceBook } from "./core/prices/book";
import { CURATED } from "./core/prices/data";
import { bundledCatalog, PRICES_VERSION as CATALOG_VERSION } from "./core/prices/snapshot";
import type { Rates, ResolvedPrice } from "./core/prices/types";
import {
	applyCatalogOverrides,
	applyCuratedOverrides,
	CATALOG_OVERRIDES,
	distrustStored,
	ENGINE_REVISION,
	MODEL_ALIASES,
} from "./price-overrides";
import { type Cost, modelKey, type ToolCall, type Turn, UNKNOWN_MODEL } from "./record";

/**
 * Local pricing engine over Broski's shared stats core (`core/`, sha-pinned by core.test.ts):
 * applies dated vendor/catalog overlays from `price-overrides.ts`, distrusts known-wrong stored
 * costs, and keeps aggregate `ledger` calls off per-request prompt-size tiers.
 */

const CURATED_WITH_LOCAL = applyCuratedOverrides(CURATED);
const CATALOG_WITH_LOCAL = applyCatalogOverrides(bundledCatalog());

const serialize = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === "function" ? String(v) : v));

/** Derived from the base catalog, local overlays and engine revision so any change re-prices stale ledgers. */
export const PRICES_VERSION: string = createHash("sha256")
	.update(
		serialize({
			catalog: CATALOG_VERSION,
			curated: CURATED_WITH_LOCAL,
			catalogOverrides: CATALOG_OVERRIDES,
			aliases: MODEL_ALIASES,
			engineRevision: ENGINE_REVISION,
		}),
	)
	.digest("hex")
	.slice(0, 16);

export { PriceBook };

let book: PriceBook | undefined;

export function priceBook(): PriceBook {
	book ??= new PriceBook(CURATED_WITH_LOCAL, CATALOG_WITH_LOCAL);
	return book;
}

export interface Priced {
	cost: Cost;
	/** The cost is the book's price, not the figure the harness recorded. */
	estimated: boolean;
	/** Tokens with no recorded cost and no price. */
	unpriced: boolean;
}

function speedRates(price: ResolvedPrice, speed: UsageCall["speed"]): Rates | undefined {
	if (speed === "fast") return price.speeds.fast;
	if (speed === "ultrafast") return price.speeds.ultrafast ?? price.speeds.fast;
	if (speed === "flex") return price.speeds.flex;
	return undefined;
}

function partsAtBase(price: ResolvedPrice, call: UsageCall): Cost {
	const r = speedRates(price, call.speed) ?? price.rates;
	const mult = (call.geo === "us" ? price.usOnlyMultiplier : 1) * price.timeMultiplier;
	const t = call.tokens;
	const longWrite = Math.min(t.cacheWrite1h, t.cacheWrite);
	const input = (t.input * r.input * mult) / 1e6;
	const output = (t.output * r.output * mult) / 1e6;
	const cacheRead = (t.cacheRead * r.cacheRead * mult) / 1e6;
	const cacheWrite = (((t.cacheWrite - longWrite) * r.cacheWrite5m + longWrite * r.cacheWrite1h) * mult) / 1e6;
	const fees = call.webSearches * price.webSearchUsd;
	return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite + fees };
}

/** Web-search fees are in `total` only: the parts are token buckets. */
export function priceCall(prices: PriceBook, call: UsageCall): Priced {
	const aliased = MODEL_ALIASES[call.model.trim().toLowerCase()];
	const trust = call.trustStored && !distrustStored(call);
	const effective = aliased !== undefined || trust !== call.trustStored ? { ...call, model: aliased ?? call.model, trustStored: trust } : call;

	if (effective.kind === "ledger") {
		const resolved = prices.resolve(effective.provider, effective.model, effective.ms);
		if (resolved && resolved.level !== "free" && resolved.tiers.length > 0) {
			const base = partsAtBase(resolved, effective);
			const stored = effective.storedUsd !== undefined && effective.storedUsd > 0 ? effective.storedUsd : undefined;
			if (stored !== undefined && effective.trustStored) {
				const scale = base.total > 0 ? stored / base.total : 0;
				return {
					cost: {
						input: base.input * scale,
						output: base.output * scale,
						cacheRead: base.cacheRead * scale,
						cacheWrite: base.cacheWrite * scale,
						total: stored,
					},
					estimated: false,
					unpriced: false,
				};
			}
			return { cost: base, estimated: resolved.level === "official" || resolved.level === "catalog", unpriced: false };
		}
	}

	const p = prices.price(effective);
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
