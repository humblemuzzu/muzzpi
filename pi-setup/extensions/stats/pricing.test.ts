import { describe, expect, test } from "bun:test";
import { tokens, type UsageCall } from "./core/call";
import { CURATED } from "./core/prices/data";
import { bundledCatalog } from "./core/prices/snapshot";
import { applyCuratedOverrides } from "./price-overrides";
import { callTurn, priceBook, priceCall, PRICES_VERSION } from "./pricing";
import { PRICES } from "./test-helpers";

const call = (over: Partial<UsageCall> = {}): UsageCall => ({
	key: "k",
	ms: Date.parse("2026-11-01T12:00:00Z"),
	provider: "anthropic",
	model: "claude-opus-5",
	tokens: tokens(1e6, 0, 0, 0, 0, 0),
	kind: "main",
	webSearches: 0,
	speed: "standard",
	geo: "global",
	storedUsd: undefined,
	trustStored: false,
	effort: "high",
	error: false,
	aborted: false,
	durationMs: 0,
	agent: undefined,
	...over,
});

describe("priceCall", () => {
	test("a figure the harness recorded and the reader trusts stands, and is not an estimate", () => {
		expect(priceCall(PRICES, call({ storedUsd: 1.5, trustStored: true }))).toMatchObject({ estimated: false, unpriced: false, cost: { total: 1.5 } });
	});

	test("no recorded figure, or one the reader distrusts, is priced from the book", () => {
		expect(priceCall(PRICES, call())).toMatchObject({ estimated: true, cost: { input: 5, total: 5 } });
		expect(priceCall(PRICES, call({ storedUsd: 99, trustStored: false })).cost.total).toBe(5);
	});

	test("a subscription plan's $0 row is priced at the model's per-token rate", () => {
		expect(priceCall(PRICES, call({ provider: "openai-codex", model: "gpt-6", tokens: tokens(100_000, 0, 0, 0, 0, 0) })).cost.total).toBeCloseTo(0.2, 12);
	});

	test("a model nothing prices is unpriced at $0; a free model is free, not unpriced", () => {
		expect(priceCall(PRICES, call({ provider: "nobody", model: "mystery" }))).toMatchObject({ unpriced: true, estimated: false, cost: { total: 0 } });
		expect(priceCall(PRICES, call({ provider: "opencode", model: "big-pickle" }))).toMatchObject({ unpriced: false, cost: { total: 0 } });
	});

	test("the prompt picks the tier and speed replaces the rates; web searches are in the total, not the token parts", () => {
		const gpt = (input: number, over: Partial<UsageCall> = {}) => priceCall(PRICES, call({ provider: "openai", model: "gpt-6", tokens: tokens(input, 0, 0, 0, 1e6, 0), ...over }));
		expect(gpt(272_000).cost.output).toBe(10);
		expect(gpt(272_001).cost.output).toBe(15);
		expect(gpt(0, { speed: "fast" }).cost.output).toBe(20);
		const searched = priceCall(priceBook(), call({ model: "claude-sonnet-5-5", tokens: tokens(0, 0, 0, 0, 0, 0), webSearches: 3 }));
		expect(searched.cost.total).toBeCloseTo(0.03, 12);
		expect(searched.cost.input + searched.cost.output + searched.cost.cacheRead + searched.cost.cacheWrite).toBe(0);
	});
});

test("the bundled book prices from vendors' pages at the date of the call", () => {
	const read = (iso: string) => priceCall(priceBook(), call({ model: "claude-sonnet-5-5", ms: Date.parse(iso), tokens: tokens(0, 1e6, 0, 0, 0, 0) })).cost.cacheRead;
	expect(read("2026-10-06T23:59:59Z")).toBeCloseTo(0.2, 12);
	expect(read("2026-10-07T00:00:00Z")).toBeCloseTo(0.1, 12);
});

test("gemini-helium is priced at Google's list rate, both spellings and effort suffixes, through every provider that serves it", () => {
	const rates = (provider: string, model: string) =>
		priceCall(priceBook(), call({ provider, model, tokens: tokens(1e6, 0, 0, 0, 1e6, 0) })).cost;
	for (const provider of ["google", "antigravity", "agy"]) {
		for (const model of ["gemini-helium", "gemini-helium-high", "gemini-helium-xhigh", "gemini-4-helium", "gemini-4-helium-high"]) {
			const helium = rates(provider, model);
			expect(helium.input).toBeCloseTo(1.5, 12);
			expect(helium.output).toBeCloseTo(7.5, 12);
		}
	}
	const xhigh = priceCall(priceBook(), call({ provider: "google", model: "gemini-4-helium", tokens: tokens(0, 1e6, 0, 0, 0, 0) }));
	expect(xhigh.unpriced).toBe(false);
	expect(xhigh.cost.cacheRead).toBeCloseTo(0.075, 12);
});

test("claude-sonnet-5-6 is priced at Anthropic's list rate", () => {
	const read = (t: UsageCall["tokens"]) => priceCall(priceBook(), call({ provider: "anthropic", model: "claude-sonnet-5-6", tokens: t }));
	const text = read(tokens(1e6, 0, 0, 0, 1e6, 0));
	expect(text.unpriced).toBe(false);
	expect(text.cost.input).toBeCloseTo(2, 12);
	expect(text.cost.output).toBeCloseTo(10, 12);
	expect(read(tokens(0, 1e6, 0, 0, 0, 0)).cost.cacheRead).toBeCloseTo(0.1, 12);
	expect(read(tokens(0, 0, 1e6, 0, 0, 0)).cost.cacheWrite).toBeCloseTo(2.5, 12);
	expect(read(tokens(0, 0, 1e6, 1e6, 0, 0)).cost.cacheWrite).toBeCloseTo(4, 12);
});

test("callTurn keys the turn by provider and model, folding Anthropic's dated ids, and keeps its outcome", () => {
	const c = call({ model: "claude-opus-5-20261001", tokens: tokens(10, 20, 40, 30, 50, 5), error: true, durationMs: 900 });
	expect(callTurn(c, priceCall(PRICES, c), [{ name: "bash", args: {} }])).toMatchObject({
		model: "anthropic/claude-opus-5",
		thinking: "high",
		input: 10,
		cacheRead: 20,
		cacheWrite: 40,
		cacheWrite1h: 30,
		output: 50,
		reasoning: 5,
		stop: "error",
		durationMs: 900,
		calls: [{ name: "bash" }],
	});
});

describe("aggregate ledger calls", () => {
	test("haiku-5-5 ledger residual prices at base rates, not the >100k per-request tier", () => {
		const b = priceBook();
		const res = priceCall(
			b,
			call({
				kind: "ledger",
				model: "claude-haiku-5-5",
				tokens: tokens(5_474_173, 0, 0, 0, 413_361, 0),
				webSearches: 343,
			}),
		);
		expect(res.cost.total).toBeCloseTo(4.1840978, 7);
		expect(res.cost.input).toBeCloseTo(0.5474173, 7);
		expect(res.cost.output).toBeCloseTo(0.2066805, 7);
		expect(res.estimated).toBe(true);
	});

	test("normal main calls to haiku-5-5 still switch at the 100,000 / 100,001 boundary", () => {
		const b = priceBook();
		const at100k = priceCall(b, call({ model: "claude-haiku-5-5", tokens: tokens(100_000, 0, 0, 0, 0, 0) }));
		const at100k1 = priceCall(b, call({ model: "claude-haiku-5-5", tokens: tokens(100_001, 0, 0, 0, 0, 0) }));
		expect(at100k.cost.input).toBeCloseTo(0.01, 12);
		expect(at100k1.cost.input).toBeCloseTo((100_001 * 0.5) / 1e6, 12);
	});

	test("ledger calls apply geo multiplier and match PriceBook.price bit-for-bit on non-tiered models", () => {
		const b = priceBook();
		const usLedger = call({
			kind: "ledger",
			model: "claude-haiku-5-5",
			geo: "us",
			tokens: tokens(1e6, 0, 0, 0, 0, 0),
			webSearches: 2,
		});
		expect(priceCall(b, usLedger).cost.total).toBeCloseTo(0.11 + 0.02, 12);

		const nonTiered = call({
			kind: "ledger",
			model: "claude-opus-5-5",
			geo: "us",
			tokens: tokens(2e6, 1e6, 5e5, 2e5, 3e5, 0),
			webSearches: 1,
		});
		const viaCall = priceCall(b, nonTiered);
		const viaBook = b.price(nonTiered);
		expect(viaCall.cost).toEqual({
			input: viaBook.cost.input,
			output: viaBook.cost.output,
			cacheRead: viaBook.cost.cacheRead,
			cacheWrite: viaBook.cost.cacheWrite,
			total: viaBook.cost.total,
		});
	});
});

describe("DeepSeek historical overlay and stored-cost distrust", () => {
	const b = priceBook();
	const ds = (model: string, iso: string, t = tokens(1e6, 1e6, 0, 0, 1e6, 0), over: Partial<UsageCall> = {}) =>
		priceCall(b, call({ provider: "deepseek", model, ms: Date.parse(iso), tokens: t, ...over }));

	test("deepseek-v4-flash walks all four historical rate periods and peak multiplier", () => {
		expect(ds("deepseek-v4-flash", "2026-04-26T12:14:59Z").cost).toMatchObject({ input: 0.14, output: 0.28, cacheRead: 0.028 });
		expect(ds("deepseek-v4-flash", "2026-04-26T12:15:00Z").cost).toMatchObject({ input: 0.14, output: 0.28, cacheRead: 0.0028 });
		expect(ds("deepseek-v4-flash", "2026-08-16T15:59:59Z").cost).toMatchObject({ input: 0.14, output: 0.28, cacheRead: 0.0028 });
		// Aug 16 16:00 UTC (off-peak)
		expect(ds("deepseek-v4-flash", "2026-08-16T16:00:00Z").cost).toMatchObject({ input: 0.22, output: 0.66, cacheRead: 0.007 });
		// Weekday peak 02:00 UTC on Aug 17 2026 (Monday) -> 2x
		expect(ds("deepseek-v4-flash", "2026-08-17T02:00:00Z").cost).toMatchObject({ input: 0.44, output: 1.32, cacheRead: 0.014 });
		// Saturday 02:00 UTC after Aug 22 16:00 UTC -> off-peak 1x
		expect(ds("deepseek-v4-flash", "2026-08-29T02:00:00Z").cost).toMatchObject({ input: 0.22, output: 0.66, cacheRead: 0.007 });
		// Sep 10 04:00 UTC -> V4.1 Flash card (04:00 is off-peak)
		expect(ds("deepseek-v4-flash", "2026-09-10T04:00:00Z").cost).toMatchObject({ input: 0.15, output: 0.6, cacheRead: 0.003 });
	});

	test("deepseek-v4-pro covers launch day, 75% promo, cache-hit cut and Aug 16 reprice", () => {
		expect(ds("deepseek-v4-pro", "2026-04-24T12:00:00Z").cost).toMatchObject({ input: 1.74, output: 3.48, cacheRead: 0.145 });
		expect(ds("deepseek-v4-pro", "2026-04-25T15:00:00Z").cost).toMatchObject({ input: 0.435, output: 0.87, cacheRead: 0.03625 });
		expect(ds("deepseek-v4-pro", "2026-04-26T12:15:00Z").cost).toMatchObject({ input: 0.435, output: 0.87, cacheRead: 0.003625 });
		expect(ds("deepseek-v4-pro", "2026-08-16T16:00:00Z").cost).toMatchObject({ input: 0.66, output: 1.98, cacheRead: 0.022 });
	});

	test("deepseek-chat preserves V3.2 pricing before Apr 24 2026 and follows V4 Flash after", () => {
		expect(ds("deepseek-chat", "2026-02-01T12:00:00Z").cost).toMatchObject({ input: 0.28, output: 0.42, cacheRead: 0.028 });
		expect(ds("deepseek-reasoner", "2026-05-01T12:00:00Z").cost).toMatchObject({ input: 0.14, output: 0.28, cacheRead: 0.0028 });
	});

	test("stored DeepSeek costs are distrusted both pre-Sep-10 and post-Sep-10 peak/off-peak", () => {
		const pre = ds("deepseek-v4-flash", "2026-06-01T12:00:00Z", tokens(0, 1e6, 0, 0, 0, 0), { storedUsd: 0.028, trustStored: true });
		expect(pre.estimated).toBe(true);
		expect(pre.cost.total).toBeCloseTo(0.0028, 12);

		// Wednesday 02:00 UTC peak -> 2x
		const peak = ds("deepseek-flash", "2026-10-14T02:00:00Z", tokens(1e6, 0, 0, 0, 0, 0), { storedUsd: 0.15, trustStored: true });
		expect(peak.estimated).toBe(true);
		expect(peak.cost.total).toBeCloseTo(0.3, 12);

		// Saturday 02:00 UTC -> 1x
		const sat = ds("deepseek-flash", "2026-10-17T02:00:00Z", tokens(1e6, 0, 0, 0, 0, 0), { storedUsd: 0.3, trustStored: true });
		expect(sat.cost.total).toBeCloseTo(0.15, 12);
	});
});

describe("vendor and catalog overlays", () => {
	const b = priceBook();

	test("Fireworks deepseek ultrafast resolves at flat 24/7 rates without Beijing peak multiplier", () => {
		const peakMs = Date.parse("2026-12-23T02:00:00Z"); // Wednesday 02:00 UTC
		const c = call({
			provider: "fireworks",
			model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
			ms: peakMs,
			tokens: tokens(1e6, 1e6, 0, 0, 1e6, 0),
		});
		const p = priceCall(b, c);
		expect(p.unpriced).toBe(false);
		expect(p.cost.input).toBeCloseTo(0.375, 12);
		expect(p.cost.output).toBeCloseTo(1.5, 12);
		expect(p.cost.cacheRead).toBeCloseTo(0.0075, 12);
		// Stored Fireworks cost still gets scaled cost parts
		const stored = priceCall(b, { ...c, storedUsd: 3.76, trustStored: true });
		expect(stored.estimated).toBe(false);
		expect(stored.cost.total).toBeCloseTo(3.76, 12);
		expect(stored.cost.input + stored.cost.output + stored.cost.cacheRead).toBeCloseTo(3.76, 12);
	});

	test("Silk Compute ergo-1.0-cyber resolves so stored turns receive cost parts", () => {
		const p = priceCall(b, call({ provider: "silkcompute", model: "ergo-1.0-cyber", tokens: tokens(1e6, 1e6, 0, 0, 1e6, 0) }));
		expect(p.unpriced).toBe(false);
		expect(p.cost).toMatchObject({ input: 1.2, output: 3.6, cacheRead: 0.036 });
	});

	test("OpenAI long-context tiers apply at 272,000 vs 272,001 across gpt-6 family", () => {
		const cases: Array<[string, number, number]> = [
			["gpt-6-astra", 50, 75],
			["gpt-6.2-astra", 40, 60],
			["gpt-6.3-astra", 40, 60],
			["gpt-6.2-sol", 10, 15],
			["gpt-6.1-sol", 10, 15],
		];
		for (const [model, shortOut, longOut] of cases) {
			const s = priceCall(b, call({ provider: "openai", model, tokens: tokens(272_000, 0, 0, 0, 1e6, 0) }));
			const l = priceCall(b, call({ provider: "openai", model, tokens: tokens(272_001, 0, 0, 0, 1e6, 0) }));
			expect(s.cost.output).toBeCloseTo(shortOut, 12);
			expect(l.cost.output).toBeCloseTo(longOut, 12);
		}
	});

	test("OpenAI gpt-5.6-sol promo window and Terra/Luna Jul 30 price cuts", () => {
		// 100k input stays below the 272k long-context tier; multiply by 10 for $/1M.
		const at = (model: string, iso: string) => {
			const c = priceCall(b, call({ provider: "openai", model, ms: Date.parse(iso), tokens: tokens(100_000, 0, 0, 0, 100_000, 0) })).cost;
			return { input: +(c.input * 10).toFixed(6), output: +(c.output * 10).toFixed(6) };
		};
		expect(at("gpt-5.6-sol", "2026-08-20T23:59:59Z")).toEqual({ input: 5, output: 30 });
		expect(at("gpt-5.6", "2026-08-21T00:00:00Z")).toEqual({ input: 4, output: 20 });
		expect(at("gpt-5.6-sol", "2026-11-30T23:59:59Z")).toEqual({ input: 4, output: 20 });
		expect(at("gpt-5.6-sol", "2026-12-01T00:00:00Z")).toEqual({ input: 5, output: 30 });
		expect(at("gpt-5.6-terra", "2026-07-29T23:59:59Z")).toEqual({ input: 2.5, output: 15 });
		expect(at("gpt-5.6-terra", "2026-07-30T00:00:00Z")).toEqual({ input: 2, output: 12 });
		expect(at("gpt-5.6-luna", "2026-07-29T23:59:59Z")).toEqual({ input: 1, output: 6 });
		expect(at("gpt-5.6-luna", "2026-07-30T00:00:00Z")).toEqual({ input: 0.2, output: 1.2 });
	});

	test("Anthropic opus-5-6 and bounded fast windows on opus-4-6, opus-4-7 and opus-4-8", () => {
		const opus56 = priceCall(b, call({ model: "claude-opus-5-6", tokens: tokens(1e6, 1e6, 1e6, 0, 1e6, 0) }));
		expect(opus56.cost).toMatchObject({ input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
		expect(priceCall(b, call({ model: "claude-opus-5-6", speed: "fast", tokens: tokens(1e6, 0, 0, 0, 1e6, 0) })).cost).toMatchObject({ input: 8, output: 40 });

		// 100k input stays below the pre-Mar-13 200k long-context tier; multiply by 10 for $/1M.
		const fast = (model: string, iso: string) =>
			+(priceCall(b, call({ model, speed: "fast", ms: Date.parse(iso), tokens: tokens(100_000, 0, 0, 0, 0, 0) })).cost.input * 10).toFixed(6);
		expect(fast("claude-opus-4-7", "2026-05-11T23:59:59Z")).toBe(5);
		expect(fast("claude-opus-4-7", "2026-05-12T00:00:00Z")).toBe(30);
		expect(fast("claude-opus-4-7", "2026-07-24T00:00:00Z")).toBe(5);
		expect(fast("claude-opus-4-8", "2026-05-27T23:59:59Z")).toBe(5);
		expect(fast("claude-opus-4-8", "2026-05-28T00:00:00Z")).toBe(10);
		expect(fast("claude-opus-4-8", "2026-11-30T00:00:00Z")).toBe(5);
		expect(fast("claude-opus-4-6", "2026-02-06T23:59:59Z")).toBe(5);
		expect(fast("claude-opus-4-6", "2026-02-07T00:00:00Z")).toBe(30);
		expect(fast("claude-opus-4-6", "2026-06-29T00:00:00Z")).toBe(5);
	});

	test("Google Gemini 4 cache writes switch from 1x to 1.25x on 2027-01-12 UTC", () => {
		const write = (model: string, iso: string) =>
			priceCall(b, call({ provider: "google", model, ms: Date.parse(iso), tokens: tokens(0, 0, 1e6, 0, 0, 0) })).cost.cacheWrite;
		for (const [model, base] of [["gemini-4-neon", 3], ["gemini-4-helium", 1.5], ["gemini-4-hydrogen", 1.5], ["gemini-4-carbon", 4], ["gemini-4-argon", 4]] as const) {
			expect(write(model, "2027-01-11T23:59:59Z")).toBeCloseTo(base, 12);
			expect(write(model, "2027-01-12T00:00:00Z")).toBeCloseTo(base * 1.25, 12);
		}
	});

	test("Moonshot Kimi aliases and k3.2-flash resolve while kimi-for-coding stays unpriced", () => {
		expect(priceCall(b, call({ provider: "kimi-coding", model: "k3", tokens: tokens(1e6, 0, 0, 0, 1e6, 0) })).cost).toMatchObject({ input: 3, output: 15 });
		expect(priceCall(b, call({ provider: "kimi-coding", model: "k3-256k", tokens: tokens(1e6, 0, 0, 0, 0, 0) })).cost.input).toBe(3);
		expect(priceCall(b, call({ provider: "kimi-coding", model: "k3.1-pro", tokens: tokens(1e6, 0, 0, 0, 0, 0) })).cost.input).toBe(2);
		expect(priceCall(b, call({ provider: "kimi-coding", model: "k3.1-pro-highspeed", tokens: tokens(1e6, 0, 0, 0, 0, 0) })).cost.input).toBe(4);
		expect(priceCall(b, call({ provider: "kimi-coding", model: "k3.2-flash", tokens: tokens(1e6, 1e6, 0, 0, 1e6, 0) })).cost).toMatchObject({ input: 0.3, output: 1.2, cacheRead: 0.006 });
		expect(priceCall(b, call({ provider: "kimi-coding", model: "kimi-for-coding-highspeed", tokens: tokens(1e6, 0, 0, 0, 0, 0) })).cost.input).toBe(1.9);
		expect(priceCall(b, call({ provider: "kimi-code", model: "kimi-for-coding", tokens: tokens(1e6, 0, 0, 0, 0, 0) })).unpriced).toBe(true);
	});

	test("Sakana fugu is unpriced before 2027-01-05 01:00 UTC and tiered at 272k after", () => {
		expect(priceCall(b, call({ provider: "sakana", model: "fugu", ms: Date.parse("2027-01-05T00:59:59Z") })).unpriced).toBe(true);
		const short = priceCall(b, call({ provider: "sakana", model: "fugu", ms: Date.parse("2027-01-05T01:00:00Z"), tokens: tokens(271_999, 0, 0, 0, 1e6, 0) }));
		const long = priceCall(b, call({ provider: "sakana", model: "fugu", ms: Date.parse("2027-01-05T01:00:00Z"), tokens: tokens(272_000, 0, 0, 0, 1e6, 0) }));
		expect(short.cost.output).toBe(25);
		expect(long.cost.output).toBe(35);
		expect(priceCall(b, call({ provider: "sakana", model: "fugu-ultra", tokens: tokens(1e6, 0, 0, 0, 0, 0) })).cost.input).toBe(10);
	});

	test("invariant: no curated model shadows a catalog snapshot card while dropping its prompt-size tiers", () => {
		const catalog = bundledCatalog();
		const now = Date.parse("2026-12-27T12:00:00Z");
		for (const vendor of applyCuratedOverrides(CURATED)) {
			for (const model of vendor.models) {
				const snap = catalog.get(`${vendor.vendor}/${model.id}`);
				if (!snap?.tiers?.length) continue;
				const resolved = b.resolve(vendor.vendor, model.id, now);
				expect(resolved?.tiers.length ?? 0).toBeGreaterThan(0);
			}
		}
	});

	test("PRICES_VERSION is a derived 16-char sha256 prefix", () => {
		expect(PRICES_VERSION).toMatch(/^[0-9a-f]{16}$/);
	});

	test("known core SpeedRates limit: fast speed applies flat speed card even above 272k", () => {
		// Core SpeedRates carries a single Rates per speed without per-speed tiers (Broski upstream).
		const fastLong = priceCall(b, call({ provider: "openai", model: "gpt-6-astra", speed: "fast", tokens: tokens(300_000, 0, 0, 0, 1e6, 0) }));
		expect(fastLong.cost.output).toBe(100);
	});
});
