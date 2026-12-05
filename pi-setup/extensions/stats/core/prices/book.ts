import { promptTokens, totalTokens, type UsageCall } from "../call";
import {
	canonicalProvider,
	isFreeModel,
	isLocalProvider,
	isPlanProvider,
	modelCandidates,
	vendorOfModel,
} from "../normalize";
import type {
	CatalogCard,
	CatalogSpeed,
	CatalogTier,
	CostParts,
	CuratedModel,
	PricedCall,
	PricePeriod,
	Rates,
	ResolvedPrice,
	Tier,
	VendorPrices,
} from "./types";

/** Vendors whose rows rank first when an unknown provider resells a model under its plain id. */
const FIRST_PARTY = [
	"anthropic",
	"openai",
	"google",
	"xai",
	"deepseek",
	"zai",
	"moonshotai",
	"minimax",
	"mistral",
	"qwen",
];

const ZERO_COST: CostParts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, fees: 0, total: 0 };
const FREE_RATES: Rates = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };

interface DatedPeriod extends PricePeriod {
	readonly fromMs: number;
	readonly toMs: number;
}

type Source =
	| {
			readonly kind: "curated";
			readonly vendor: VendorPrices;
			readonly model: CuratedModel;
			readonly periods: readonly DatedPeriod[];
	  }
	| { readonly kind: "catalog"; readonly vendor: string; readonly id: string; readonly card: CatalogCard }
	| { readonly kind: "free"; readonly vendor: string; readonly id: string };

function fnv1a(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
	return (h >>> 0).toString(36);
}

function isZero(card: CatalogCard): boolean {
	return card.input === 0 && card.output === 0 && !card.tiers?.length;
}

function defined<T extends object>(o: T): T {
	return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function isFreeRates(r: Rates): boolean {
	return r.input === 0 && r.output === 0 && r.cacheRead === 0 && r.cacheWrite5m === 0 && r.cacheWrite1h === 0;
}

/**
 * A catalog card's missing cache prices, from the vendor's published rules: Anthropic writes cost 1.25x (5 minutes)
 * and 2x (1 hour) of input; elsewhere an unpriced write or read is billed as plain input.
 */
function ratesOf(vendor: string, c: CatalogCard | CatalogTier): Rates {
	const anthropic = vendor === "anthropic";
	const cacheWrite5m = c.cacheWrite5m ?? (anthropic ? c.input * 1.25 : c.input);
	return {
		input: c.input,
		output: c.output,
		cacheRead: c.cacheRead ?? c.input,
		cacheWrite5m,
		cacheWrite1h: c.cacheWrite1h ?? (anthropic ? c.input * 2 : cacheWrite5m),
	};
}

function dated(model: CuratedModel): DatedPeriod[] {
	return model.periods.map((p) => ({
		...p,
		fromMs: p.from ? Date.parse(p.from) : Number.NEGATIVE_INFINITY,
		toMs: p.to ? Date.parse(p.to) : Number.POSITIVE_INFINITY,
	}));
}

/**
 * Prices calls from vendors' own pages first, then from public catalogs, never from a near-miss: a model the
 * book cannot place is unpriced. Plan providers (subscriptions that record $0) are priced at the model vendor's
 * per-token rate, the API-equivalent cost.
 */
export class PriceBook {
	private readonly curated = new Map<string, Source & { kind: "curated" }>();
	private readonly vendors = new Map<string, VendorPrices>();
	private catalog = new Map<string, CatalogCard>();
	private readonly catalogById = new Map<string, Array<readonly [string, CatalogCard]>>();
	private readonly memo = new Map<string, Source | null>();

	constructor(curated: readonly VendorPrices[], catalog: ReadonlyMap<string, CatalogCard>) {
		for (const vendor of curated) {
			this.vendors.set(vendor.vendor, vendor);
			for (const model of vendor.models) {
				const source = { kind: "curated" as const, vendor, model, periods: dated(model) };
				for (const id of [model.id, ...(model.aliases ?? [])]) this.curated.set(`${vendor.vendor}/${id}`, source);
			}
		}
		this.setCatalog(catalog);
	}

	/** Replaces the catalog layer (a refreshed download); curated prices are untouched. */
	setCatalog(catalog: ReadonlyMap<string, CatalogCard>): void {
		this.catalog = new Map(catalog);
		this.catalogById.clear();
		for (const [key, card] of this.catalog) {
			const slash = key.indexOf("/");
			const id = key.slice(slash + 1);
			const rows = this.catalogById.get(id) ?? [];
			rows.push([key.slice(0, slash), card]);
			this.catalogById.set(id, rows);
		}
		this.memo.clear();
	}

	get catalogSize(): number {
		return this.catalog.size;
	}

	/** The price a call to `model` through `provider` paid at `ms`, or undefined when no source prices it. */
	resolve(provider: string, model: string, ms: number): ResolvedPrice | undefined {
		const key = `${provider}\u0000${model}`;
		let source = this.memo.get(key);
		if (source === undefined) {
			source = this.find(provider, model) ?? null;
			this.memo.set(key, source);
		}
		return source ? this.at(source, ms) : undefined;
	}

	/** The vendor and model id a call groups under when nothing prices it: the id with every wrapper removed. */
	identify(provider: string, model: string): { vendor: string; model: string } {
		const candidates = modelCandidates(model);
		const id = candidates[candidates.length - 1] || model.trim().toLowerCase() || "unknown";
		return { vendor: vendorOfModel(id) ?? (canonicalProvider(provider) || "unknown"), model: id };
	}

	price(call: UsageCall): PricedCall {
		const resolved = this.resolve(call.provider, call.model, call.ms);
		const named =
			resolved && resolved.level !== "free"
				? { vendor: resolved.vendor, model: resolved.id }
				: this.identify(call.provider, call.model);
		const stored = call.storedUsd !== undefined && call.storedUsd > 0 ? call.storedUsd : undefined;
		if (stored !== undefined && (call.trustStored || !resolved)) {
			const list = resolved && resolved.level !== "free" ? compute(resolved, call) : undefined;
			const scale = list && list.cost.total > 0 ? stored / list.cost.total : 0;
			const cost: CostParts = list
				? {
						input: list.cost.input * scale,
						output: list.cost.output * scale,
						cacheRead: list.cost.cacheRead * scale,
						cacheWrite: list.cost.cacheWrite * scale,
						fees: list.cost.fees * scale,
						total: stored,
					}
				: { ...ZERO_COST, total: stored };
			return {
				cost,
				source: "stored",
				tierFrom: list?.tierFrom ?? 0,
				cacheSavings: list?.cacheSavings ?? 0,
				speedPremium: (list?.speedPremium ?? 0) * scale,
				sig: resolved?.sig ?? "stored",
				...named,
			};
		}
		if (!resolved || resolved.level === "free") {
			const source = resolved ? "free" : totalTokens(call.tokens) > 0 ? "unpriced" : "free";
			return {
				cost: ZERO_COST,
				source,
				tierFrom: 0,
				cacheSavings: 0,
				speedPremium: 0,
				sig: resolved?.sig ?? "none",
				...named,
			};
		}
		return { ...compute(resolved, call), source: resolved.level, sig: resolved.sig, ...named };
	}

	private find(provider: string, model: string): Source | undefined {
		const raw = provider.trim().toLowerCase();
		const prov = canonicalProvider(raw);
		if (isLocalProvider(raw)) return { kind: "free", vendor: prov, id: model };
		const candidates = modelCandidates(model);
		for (const id of candidates) {
			const vendor = vendorOfModel(id) ?? (this.vendors.has(prov) ? prov : undefined);
			const hit = vendor ? this.curated.get(`${vendor}/${id}`) : undefined;
			if (hit) return hit;
		}
		for (const id of candidates) {
			const own = this.catalog.get(`${prov}/${id}`);
			if (!own) continue;
			if (!isZero(own)) return { kind: "catalog", vendor: prov, id, card: own };
			if (!isPlanProvider(raw)) return { kind: "free", vendor: prov, id };
		}
		for (const id of candidates) {
			const vendor = vendorOfModel(id);
			const card = vendor ? this.catalog.get(`${vendor}/${id}`) : undefined;
			if (vendor && card && !isZero(card)) return { kind: "catalog", vendor, id, card };
		}
		for (const id of candidates) {
			const rows = (this.catalogById.get(id) ?? []).filter(([, card]) => !isZero(card));
			const pick = FIRST_PARTY.map((v) => rows.find(([p]) => p === v)).find((r) => r !== undefined) ?? rows[0];
			if (pick) return { kind: "catalog", vendor: pick[0], id, card: pick[1] };
		}
		return isFreeModel(model) ? { kind: "free", vendor: prov, id: model } : undefined;
	}

	private at(source: Source, ms: number): ResolvedPrice | undefined {
		const rules = this.vendors.get(source.kind === "curated" ? source.vendor.vendor : source.vendor);
		const fees = { webSearchUsd: rules?.webSearchUsd ?? 0, usOnlyMultiplier: rules?.usOnlyMultiplier ?? 1 };
		const base =
			source.kind === "free"
				? freeBase(source)
				: source.kind === "catalog"
					? catalogBase(source, fees)
					: curatedBase(source, fees, ms);
		return base && { ...base, sig: fnv1a(JSON.stringify(base)) };
	}
}

type Base = Omit<ResolvedPrice, "sig">;
type Fees = Pick<ResolvedPrice, "webSearchUsd" | "usOnlyMultiplier">;

function freeBase(source: Source & { kind: "free" }): Base {
	const none = { tiers: [], speeds: {}, webSearchUsd: 0, usOnlyMultiplier: 1, timeMultiplier: 1 };
	return { vendor: source.vendor, id: source.id, level: "free", rates: FREE_RATES, ...none };
}

function catalogBase(source: Source & { kind: "catalog" }, fees: Fees): Base {
	const { card, vendor } = source;
	const rates = ratesOf(vendor, card);
	const tiers: Tier[] = (card.tiers ?? []).map((t) => ({ fromPrompt: t.fromPrompt, ...ratesOf(vendor, t) }));
	const speed = (s: CatalogSpeed | undefined): Rates | undefined =>
		s ? ratesOf(vendor, { ...s, cacheWrite5m: rates.cacheWrite5m, cacheWrite1h: rates.cacheWrite1h }) : undefined;
	const speeds = defined({ fast: speed(card.fast), flex: speed(card.flex) });
	return { vendor, id: source.id, level: "catalog", rates, tiers, speeds, ...fees, timeMultiplier: 1 };
}

function curatedBase(source: Source & { kind: "curated" }, fees: Fees, ms: number): Base | undefined {
	const period = source.periods.find((p) => ms >= p.fromMs && ms < p.toMs);
	if (!period) return undefined;
	return {
		vendor: source.vendor.vendor,
		id: source.model.id,
		level: isFreeRates(period.rates) && !period.tiers?.length ? "free" : "official",
		rates: period.rates,
		tiers: [...(period.tiers ?? [])].sort((a, b) => a.fromPrompt - b.fromPrompt),
		speeds: defined({ fast: period.fast, ultrafast: period.ultrafast, flex: period.flex }),
		...fees,
		timeMultiplier: source.vendor.timeMultiplier?.(ms) ?? 1,
	};
}

interface Computed {
	readonly cost: CostParts;
	readonly tierFrom: number;
	readonly cacheSavings: number;
	readonly speedPremium: number;
}

function partsAt(r: Rates, call: UsageCall, multiplier: number, fees: number): CostParts {
	const t = call.tokens;
	const longWrite = Math.min(t.cacheWrite1h, t.cacheWrite);
	const input = (t.input * r.input * multiplier) / 1e6;
	const output = (t.output * r.output * multiplier) / 1e6;
	const cacheRead = (t.cacheRead * r.cacheRead * multiplier) / 1e6;
	const cacheWrite = (((t.cacheWrite - longWrite) * r.cacheWrite5m + longWrite * r.cacheWrite1h) * multiplier) / 1e6;
	return { input, output, cacheRead, cacheWrite, fees, total: input + output + cacheRead + cacheWrite + fees };
}

/**
 * The rates a speed replaces the standard ones with. Ultrafast falls back to fast where a vendor publishes no
 * ultrafast card; a speed with no card at all is billed at standard, which is what such a vendor charges.
 */
function speedRates(price: ResolvedPrice, speed: UsageCall["speed"]): Rates | undefined {
	if (speed === "fast") return price.speeds.fast;
	if (speed === "ultrafast") return price.speeds.ultrafast ?? price.speeds.fast;
	if (speed === "flex") return price.speeds.flex;
	return undefined;
}

/** One request at its tier: the prompt (input plus cache reads and writes) picks the tier for every token. */
function compute(price: ResolvedPrice, call: UsageCall): Computed {
	const t = call.tokens;
	const prompt = promptTokens(t);
	let tier: Tier | undefined;
	for (const candidate of price.tiers) if (prompt >= candidate.fromPrompt) tier = candidate;
	const standard = tier ?? price.rates;
	const r = speedRates(price, call.speed) ?? standard;
	const multiplier = (call.geo === "us" ? price.usOnlyMultiplier : 1) * price.timeMultiplier;
	const fees = call.webSearches * price.webSearchUsd;
	const cost = partsAt(r, call, multiplier, fees);
	const asInput = ((t.cacheRead + t.cacheWrite) * r.input * multiplier) / 1e6;
	return {
		cost,
		tierFrom: tier?.fromPrompt ?? 0,
		cacheSavings: Math.max(0, asInput - cost.cacheRead - cost.cacheWrite),
		speedPremium: r === standard ? 0 : Math.max(0, cost.total - partsAt(standard, call, multiplier, fees).total),
	};
}
