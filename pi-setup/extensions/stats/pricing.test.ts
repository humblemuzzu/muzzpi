import { describe, expect, test } from "bun:test";
import { tokens, type UsageCall } from "./core/call";
import { callTurn, priceBook, priceCall } from "./pricing";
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
