import type { UsageCall } from "./core/call";
import { canonicalProvider } from "./core/normalize";
import { priceMultiplierAt } from "./core/prices/deepseek-peak";
import type { CatalogCard, CuratedModel, PricePeriod, Rates, Tier, VendorPrices } from "./core/prices/types";

/** Bump when pricing engine behaviour changes (distrust or aggregate rules) without a rate-card edit. */
export const ENGINE_REVISION = 1;

const flatRates = (input: number, output: number, cacheRead: number): Rates => ({
	input,
	output,
	cacheRead,
	cacheWrite5m: input,
	cacheWrite1h: input,
});

const anthropicCard = (input: number, output: number, cacheRead: number): Rates => ({
	input,
	output,
	cacheRead,
	cacheWrite5m: input * 1.25,
	cacheWrite1h: input * 2,
});

const anthropicOver200k = (input: number, output: number, cacheRead: number): Tier => ({
	fromPrompt: 200_001,
	...anthropicCard(input, output, cacheRead),
});

const openaiCard = (input: number, output: number, cacheRead: number, write30m: number, write12h: number): Rates => ({
	input,
	output,
	cacheRead,
	cacheWrite5m: write30m,
	cacheWrite1h: write12h,
});

const openaiLong = (input: number, output: number, cacheRead: number, write30m: number, write12h: number): Tier => ({
	fromPrompt: 272_001,
	...openaiCard(input, output, cacheRead, write30m, write12h),
});

const gemini4Rates = (input: number, output: number, cacheRead: number, writeMultiplier: number): Rates => ({
	input,
	output,
	cacheRead,
	cacheWrite5m: input * writeMultiplier,
	cacheWrite1h: input * writeMultiplier,
});

const GEMINI_4_PAID_WRITES = "2027-01-12T00:00:00Z";
const GPT_62_ULTRAFAST_6X = "2027-03-01T08:00:00Z";

function gemini4Periods(input: number, output: number, cacheRead: number, from?: string, to?: string): PricePeriod[] {
	const at = (writeMult: number): Pick<PricePeriod, "rates" | "fast" | "flex"> => ({
		rates: gemini4Rates(input, output, cacheRead, writeMult),
		fast: gemini4Rates(input * 1.8, output * 1.8, cacheRead * 1.8, writeMult),
		flex: gemini4Rates(input * 0.5, output * 0.5, cacheRead * 0.5, writeMult),
	});
	if (to && to <= GEMINI_4_PAID_WRITES) return [{ from, to, ...at(1) }];
	return [
		{ from, to: GEMINI_4_PAID_WRITES, ...at(1) },
		{ from: GEMINI_4_PAID_WRITES, to, ...at(1.25) },
	];
}

const DEEPSEEK_V4_FLASH_PERIODS: readonly PricePeriod[] = [
	{ to: "2026-04-26T12:15:00Z", rates: flatRates(0.14, 0.28, 0.028) },
	{ from: "2026-04-26T12:15:00Z", to: "2026-08-16T16:00:00Z", rates: flatRates(0.14, 0.28, 0.0028) },
	{ from: "2026-08-16T16:00:00Z", to: "2026-09-10T04:00:00Z", rates: flatRates(0.22, 0.66, 0.007) },
	{ from: "2026-09-10T04:00:00Z", rates: flatRates(0.15, 0.6, 0.003) },
];

const DEEPSEEK_VENDOR: VendorPrices = {
	vendor: "deepseek",
	url: "https://api-docs.deepseek.com/quick_start/pricing",
	checked: "2026-12-27",
	timeMultiplier: (ms) => priceMultiplierAt(new Date(ms)),
	models: [
		{
			id: "deepseek-flash",
			aliases: ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1214", "deepseek-v4.1-flash-1017"],
			periods: [{ rates: flatRates(0.15, 0.6, 0.003) }],
		},
		{
			id: "deepseek-v4-flash",
			aliases: ["deepseek-v4-flash-vision-exp"],
			periods: DEEPSEEK_V4_FLASH_PERIODS,
		},
		{
			id: "deepseek-chat",
			aliases: ["deepseek-reasoner"],
			periods: [
				{ to: "2026-04-24T00:00:00Z", rates: flatRates(0.28, 0.42, 0.028) },
				{ from: "2026-04-24T00:00:00Z", to: "2026-04-26T12:15:00Z", rates: flatRates(0.14, 0.28, 0.028) },
				{ from: "2026-04-26T12:15:00Z", to: "2026-08-16T16:00:00Z", rates: flatRates(0.14, 0.28, 0.0028) },
				{ from: "2026-08-16T16:00:00Z", to: "2026-09-10T04:00:00Z", rates: flatRates(0.22, 0.66, 0.007) },
				{ from: "2026-09-10T04:00:00Z", rates: flatRates(0.15, 0.6, 0.003) },
			],
		},
		{
			id: "deepseek-v4-pro",
			periods: [
				{ to: "2026-04-25T00:00:00Z", rates: flatRates(1.74, 3.48, 0.145) },
				{ from: "2026-04-25T00:00:00Z", to: "2026-04-26T12:15:00Z", rates: flatRates(0.435, 0.87, 0.03625) },
				{ from: "2026-04-26T12:15:00Z", to: "2026-08-16T16:00:00Z", rates: flatRates(0.435, 0.87, 0.003625) },
				{ from: "2026-08-16T16:00:00Z", rates: flatRates(0.66, 1.98, 0.022) },
			],
		},
	],
};

const ANTHROPIC_OVERRIDES: readonly CuratedModel[] = [
	{ id: "claude-opus-5-6", periods: [{ rates: anthropicCard(4, 20, 0.2), fast: anthropicCard(8, 40, 0.4) }] },
	{ id: "claude-sonnet-5-6", periods: [{ rates: anthropicCard(2, 10, 0.1) }] },
	{
		id: "claude-opus-4-8",
		periods: [
			{ to: "2026-05-28T00:00:00Z", rates: anthropicCard(5, 25, 0.5) },
			{ from: "2026-05-28T00:00:00Z", to: "2026-11-30T00:00:00Z", rates: anthropicCard(5, 25, 0.5), fast: anthropicCard(10, 50, 1) },
			{ from: "2026-11-30T00:00:00Z", rates: anthropicCard(5, 25, 0.5) },
		],
	},
	{
		id: "claude-opus-4-7",
		periods: [
			{ to: "2026-05-12T00:00:00Z", rates: anthropicCard(5, 25, 0.5) },
			{ from: "2026-05-12T00:00:00Z", to: "2026-07-24T00:00:00Z", rates: anthropicCard(5, 25, 0.5), fast: anthropicCard(30, 150, 3) },
			{ from: "2026-07-24T00:00:00Z", rates: anthropicCard(5, 25, 0.5) },
		],
	},
	{
		id: "claude-opus-4-6",
		periods: [
			{ to: "2026-02-07T00:00:00Z", rates: anthropicCard(5, 25, 0.5), tiers: [anthropicOver200k(10, 37.5, 1)] },
			{ from: "2026-02-07T00:00:00Z", to: "2026-03-13T00:00:00Z", rates: anthropicCard(5, 25, 0.5), tiers: [anthropicOver200k(10, 37.5, 1)], fast: anthropicCard(30, 150, 3) },
			{ from: "2026-03-13T00:00:00Z", to: "2026-06-29T00:00:00Z", rates: anthropicCard(5, 25, 0.5), fast: anthropicCard(30, 150, 3) },
			{ from: "2026-06-29T00:00:00Z", rates: anthropicCard(5, 25, 0.5) },
		],
	},
];

const OPENAI_OVERRIDES: readonly CuratedModel[] = [
	{
		id: "gpt-6.3-astra",
		periods: [
			{
				rates: openaiCard(8, 40, 0.4, 10, 20),
				tiers: [openaiLong(16, 60, 0.8, 20, 40)],
				fast: openaiCard(16, 80, 0.8, 20, 40),
			},
		],
	},
	{
		id: "gpt-6.2-astra",
		periods: [
			{
				to: GPT_62_ULTRAFAST_6X,
				rates: openaiCard(8, 40, 0.4, 10, 20),
				tiers: [openaiLong(16, 60, 0.8, 20, 40)],
				fast: openaiCard(16, 80, 0.8, 20, 40),
				ultrafast: openaiCard(24, 120, 1.2, 30, 60),
			},
			{
				from: GPT_62_ULTRAFAST_6X,
				rates: openaiCard(8, 40, 0.4, 10, 20),
				tiers: [openaiLong(16, 60, 0.8, 20, 40)],
				fast: openaiCard(16, 80, 0.8, 20, 40),
				ultrafast: openaiCard(48, 240, 2.4, 60, 120),
			},
		],
	},
	{
		id: "gpt-6.2-sol",
		periods: [
			{
				to: GPT_62_ULTRAFAST_6X,
				rates: openaiCard(2, 10, 0.1, 2.5, 5),
				tiers: [openaiLong(4, 15, 0.2, 5, 10)],
				fast: openaiCard(4, 20, 0.2, 5, 10),
				ultrafast: openaiCard(6, 30, 0.3, 7.5, 15),
			},
			{
				from: GPT_62_ULTRAFAST_6X,
				rates: openaiCard(2, 10, 0.1, 2.5, 5),
				tiers: [openaiLong(4, 15, 0.2, 5, 10)],
				fast: openaiCard(4, 20, 0.2, 5, 10),
				ultrafast: openaiCard(12, 60, 0.6, 15, 30),
			},
		],
	},
	{
		id: "gpt-6-astra",
		periods: [
			{
				rates: openaiCard(10, 50, 1, 12.5, 25),
				tiers: [openaiLong(20, 75, 2, 25, 50)],
				fast: openaiCard(20, 100, 2, 25, 50),
				ultrafast: openaiCard(60, 300, 6, 75, 150),
				flex: openaiCard(5, 25, 0.5, 6.25, 12.5),
			},
		],
	},
	{
		id: "gpt-6.1-sol",
		periods: [
			{
				rates: openaiCard(2, 10, 0.1, 2.5, 5),
				tiers: [openaiLong(4, 15, 0.2, 5, 10)],
				fast: openaiCard(4, 20, 0.2, 5, 10),
				ultrafast: openaiCard(12, 60, 0.6, 15, 30),
				flex: openaiCard(1, 5, 0.05, 1.25, 2.5),
			},
		],
	},
	{
		id: "gpt-5.6-sol",
		aliases: ["gpt-5.6"],
		periods: [
			{
				to: "2026-08-21T00:00:00Z",
				rates: openaiCard(5, 30, 0.5, 6.25, 12.5),
				tiers: [openaiLong(10, 45, 1, 12.5, 25)],
				fast: openaiCard(10, 60, 1, 12.5, 25),
				flex: openaiCard(2.5, 15, 0.25, 3.125, 6.25),
			},
			{
				from: "2026-08-21T00:00:00Z",
				to: "2026-12-01T00:00:00Z",
				rates: openaiCard(4, 20, 0.4, 5, 10),
				tiers: [openaiLong(8, 30, 0.8, 10, 20)],
				fast: openaiCard(8, 40, 0.8, 10, 20),
				flex: openaiCard(2, 10, 0.2, 2.5, 5),
			},
			{
				from: "2026-12-01T00:00:00Z",
				rates: openaiCard(5, 30, 0.5, 6.25, 12.5),
				tiers: [openaiLong(10, 45, 1, 12.5, 25)],
				fast: openaiCard(10, 60, 1, 12.5, 25),
				flex: openaiCard(2.5, 15, 0.25, 3.125, 6.25),
			},
		],
	},
	{
		id: "gpt-5.6-terra",
		periods: [
			{
				to: "2026-07-30T00:00:00Z",
				rates: openaiCard(2.5, 15, 0.25, 3.125, 6.25),
				tiers: [openaiLong(5, 22.5, 0.5, 6.25, 12.5)],
			},
			{
				from: "2026-07-30T00:00:00Z",
				rates: openaiCard(2, 12, 0.2, 2.5, 5),
				tiers: [openaiLong(4, 18, 0.4, 5, 10)],
				fast: openaiCard(4, 24, 0.4, 5, 10),
				flex: openaiCard(1, 6, 0.1, 1.25, 2.5),
			},
		],
	},
	{
		id: "gpt-5.6-luna",
		periods: [
			{
				to: "2026-07-30T00:00:00Z",
				rates: openaiCard(1, 6, 0.1, 1.25, 2.5),
				tiers: [openaiLong(2, 9, 0.2, 2.5, 5)],
			},
			{
				from: "2026-07-30T00:00:00Z",
				rates: openaiCard(0.2, 1.2, 0.02, 0.25, 0.5),
				tiers: [openaiLong(0.4, 1.8, 0.04, 0.5, 1)],
				fast: openaiCard(0.4, 2.4, 0.04, 0.5, 1),
				flex: openaiCard(0.1, 0.6, 0.01, 0.125, 0.25),
			},
		],
	},
];

const GOOGLE_OVERRIDES: readonly CuratedModel[] = [
	{ id: "gemini-4-neon", periods: gemini4Periods(3, 15, 0.15) },
	{ id: "gemini-4-helium", aliases: ["gemini-helium"], periods: gemini4Periods(1.5, 7.5, 0.075) },
	{ id: "gemini-4-hydrogen", periods: gemini4Periods(1.5, 7.5, 0.075) },
	{
		id: "gemini-4-carbon",
		periods: [...gemini4Periods(2, 10, 0.1, undefined, "2026-12-01T00:00:00Z"), ...gemini4Periods(4, 20, 0.2, "2026-12-01T00:00:00Z")],
	},
	{
		id: "gemini-4-argon",
		periods: [...gemini4Periods(2, 10, 0.1, undefined, "2026-12-01T00:00:00Z"), ...gemini4Periods(4, 20, 0.2, "2026-12-01T00:00:00Z")],
	},
];

const MOONSHOT_VENDOR: VendorPrices = {
	vendor: "moonshotai",
	url: "https://platform.kimi.ai/docs/pricing/chat",
	checked: "2026-12-27",
	models: [
		{ id: "kimi-k3", aliases: ["k3", "k3-256k"], periods: [{ rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite5m: 3, cacheWrite1h: 6 } }] },
		{ id: "kimi-k3.1-pro", aliases: ["k3.1-pro"], periods: [{ rates: { input: 2, output: 10, cacheRead: 0.2, cacheWrite5m: 2, cacheWrite1h: 4 } }] },
		{ id: "kimi-k3.1-pro-highspeed", aliases: ["k3.1-pro-highspeed"], periods: [{ rates: { input: 4, output: 20, cacheRead: 0.2, cacheWrite5m: 4, cacheWrite1h: 8 } }] },
		{ id: "kimi-k3.2-flash", aliases: ["k3.2-flash"], periods: [{ rates: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite5m: 0.3, cacheWrite1h: 0.6 } }] },
		{ id: "kimi-k2.7-code-highspeed", aliases: ["kimi-for-coding-highspeed"], periods: [{ rates: flatRates(1.9, 8, 0.38) }] },
	],
};

const SAKANA_VENDOR: VendorPrices = {
	vendor: "sakana",
	url: "https://console.sakana.ai/pricing",
	checked: "2026-12-27",
	webSearchUsd: 0.007,
	models: [
		{
			id: "fugu",
			periods: [
				{
					from: "2027-01-05T01:00:00Z",
					rates: flatRates(5, 25, 0.25),
					tiers: [{ fromPrompt: 272_000, ...flatRates(7, 35, 0.35) }],
				},
			],
		},
		{
			id: "fugu-ultra",
			aliases: ["fugu-ultra-v2.0"],
			periods: [
				{
					rates: flatRates(5, 30, 0.5),
					tiers: [{ fromPrompt: 272_001, ...flatRates(10, 45, 1) }],
				},
			],
		},
		{ id: "fugu-max", aliases: ["fugu-max-v2.0"], periods: [{ rates: flatRates(1, 4.5, 0.1) }] },
		{ id: "fugu-max-v1.0", periods: [{ rates: flatRates(2, 6, 0.25) }] },
	],
};

/** Reseller / flat-rate provider cards kept out of `deepseek` so Beijing peak multipliers never apply to them. */
export const CATALOG_OVERRIDES: Readonly<Record<string, CatalogCard>> = {
	"fireworks/deepseek-v4p1-flash-1214-ultrafast": { input: 0.375, output: 1.5, cacheRead: 0.0075, cacheWrite5m: 0.375, cacheWrite1h: 0.375 },
	"fireworks/deepseek-v4p1-flash-1214": { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite5m: 0.15, cacheWrite1h: 0.15 },
	"silkcompute/ergo-1.0-cyber": { input: 1.2, output: 3.6, cacheRead: 0.036, cacheWrite5m: 1.2, cacheWrite1h: 1.2 },
};

/** Exact model id rewrites applied before lookup so even custom test PriceBooks resolve plan aliases. */
export const MODEL_ALIASES: Readonly<Record<string, string>> = {
	k3: "kimi-k3",
	"k3-256k": "kimi-k3",
	"k3.1-pro": "kimi-k3.1-pro",
	"k3.1-pro-highspeed": "kimi-k3.1-pro-highspeed",
	"k3.2-flash": "kimi-k3.2-flash",
	"kimi-for-coding-highspeed": "kimi-k2.7-code-highspeed",
	"gpt-5.6": "gpt-5.6-sol",
};

function mergeModels(base: readonly CuratedModel[], patches: readonly CuratedModel[]): CuratedModel[] {
	const byId = new Map(patches.map((m) => [m.id, m]));
	const merged = base.map((m) => byId.get(m.id) ?? m);
	const seen = new Set(base.map((m) => m.id));
	for (const p of patches) if (!seen.has(p.id)) merged.push(p);
	return merged;
}

export function applyCuratedOverrides(curated: readonly VendorPrices[]): readonly VendorPrices[] {
	const patched = curated.map((vendor) => {
		if (vendor.vendor === "deepseek") return DEEPSEEK_VENDOR;
		if (vendor.vendor === "anthropic") return { ...vendor, models: mergeModels(vendor.models, ANTHROPIC_OVERRIDES) };
		if (vendor.vendor === "openai") return { ...vendor, models: mergeModels(vendor.models, OPENAI_OVERRIDES) };
		if (vendor.vendor === "google") return { ...vendor, models: mergeModels(vendor.models, GOOGLE_OVERRIDES) };
		return vendor;
	});
	return [...patched, MOONSHOT_VENDOR, SAKANA_VENDOR];
}

export function applyCatalogOverrides(catalog: ReadonlyMap<string, CatalogCard>): Map<string, CatalogCard> {
	const out = new Map(catalog);
	for (const [k, v] of Object.entries(CATALOG_OVERRIDES)) out.set(k, v);
	return out;
}

/** pi's stored DeepSeek costs used stale V4 rates (Apr–Sep 2026) and missed peak hours on older runs. */
export function distrustStored(call: UsageCall): boolean {
	return canonicalProvider(call.provider) === "deepseek";
}
