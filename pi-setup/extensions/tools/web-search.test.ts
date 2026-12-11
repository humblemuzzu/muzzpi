import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { searchWithFallback, type ChainOptions } from "./lib/web/chain";
import { ProviderHealth } from "./lib/web/health";
import { ProviderError } from "./lib/web/http";
import { contextBody, createContextProvider } from "./lib/web/providers/context";
import { createDeepSeekProvider, deepseekQuery } from "./lib/web/providers/deepseek";
import { createExaProvider, exaBody } from "./lib/web/providers/exa";
import { cleanUrl, type Hit, type ProviderCall, type ProviderId, type SearchProvider, type SearchRequest } from "./lib/web/types";
import { buildRequest, CONFIG_DEFAULTS, createWebSearchTool, formatCappedHits, type WebSearchExtConfig } from "./web-search";

type Reply = { status: number; body: unknown; delayMs?: number; headers?: Record<string, string> };
type Route = "exa" | "context" | "deepseek";

const replies: Record<Route, (body: any) => Reply> = {} as any;
const seen: Record<Route, any[]> = { exa: [], context: [], deepseek: [] };

const server = Bun.serve({
	port: 0,
	async fetch(req) {
		const route = new URL(req.url).pathname.slice(1) as Route;
		const body = await req.json();
		seen[route].push({ body, auth: req.headers.get("authorization") ?? req.headers.get("x-api-key") });
		const reply = replies[route](body);
		if (reply.delayMs) await Bun.sleep(reply.delayMs);
		return new Response(JSON.stringify(reply.body), {
			status: reply.status,
			headers: { "content-type": "application/json", ...reply.headers },
		});
	},
});
afterAll(() => server.stop(true));

const base = `http://127.0.0.1:${server.port}`;
const config: WebSearchExtConfig = {
	...CONFIG_DEFAULTS,
	endpoints: {
		exa: `${base}/exa`,
		context: `${base}/context`,
		deepseek: `${base}/deepseek`,
	},
	timeoutSecs: { exa: 2, context: 2, deepseek: 2 },
};
const allKeys = { EXA_API_KEY: "exa-key", CONTEXT_DEV_API_KEY: "ctx-key", DEEPSEEK_API_KEY: "ds-key" };

const exaOk = (n = 2, extra: Record<string, unknown> = {}): Reply => ({
	status: 200,
	body: {
		requestId: "req-1",
		results: Array.from({ length: n }, (_, i) => ({
			url: `https://exa.example.com/doc-${i}`,
			title: `Exa Doc ${i}`,
			publishedDate: "2026-11-15T00:00:00.000Z",
			highlights: [`exa highlight ${i}`],
		})),
		costDollars: { total: 0.007 },
		...extra,
	},
});
const contextOk = (n = 2): Reply => ({
	status: 200,
	body: {
		results: Array.from({ length: n }, (_, i) => ({
			url: `https://docs.example.com/page-${i}`,
			title: `Page ${i}`,
			description: `description ${i}`,
			relevance: "high",
			markdown: { markdown: null, code: "NOT_REQUESTED" },
			highlights: { highlights: [`passage ${i}a`, `passage ${i}b`], code: "SUCCESS" },
		})),
		query: "q",
		request_id: "r",
		cache_metadata: { status: "miss", age_ms: 0 },
		key_metadata: { credits_consumed: 2, credits_remaining: 998 },
	},
});
const deepseekOk = (prefix = "ds"): Reply => ({
	status: 200,
	body: {
		results: [
			{ title: `${prefix} one`, url: `https://${prefix}.example.org/one`, summary: `${prefix} summary one`, content: "", date: "2026-10-01T00:00:00+00:00" },
			{ title: `${prefix} two`, url: `https://${prefix}.example.org/two`, summary: `${prefix} summary two`, content: "" },
		],
	},
});

let healthFile: string;
let health: ProviderHealth;
beforeEach(() => {
	for (const route of Object.keys(seen) as Route[]) seen[route] = [];
	replies.exa = () => exaOk();
	replies.context = () => contextOk();
	replies.deepseek = () => deepseekOk();
	healthFile = join(mkdtempSync(join(tmpdir(), "web-search-")), "health.json");
	health = new ProviderHealth(healthFile);
});

function tool(env: Record<string, string | undefined> = allKeys, now?: () => number) {
	return createWebSearchTool(config, { env, health, now }) as any;
}
async function runOn(t: any, params: Record<string, unknown>, signal?: AbortSignal) {
	const r = await t.execute("t", params, signal, undefined, {});
	return { text: r.content[0].text as string, isError: Boolean(r.isError), details: r.details };
}
async function run(params: Record<string, unknown>, env?: Record<string, string | undefined>, signal?: AbortSignal) {
	return runOn(tool(env), params, signal);
}

describe("web_search 3-layer chain (Exa → Context.dev → DeepSeek)", () => {
	test("defaults to exa, context, deepseek in every mode", () => {
		expect(CONFIG_DEFAULTS.order).toEqual(["exa", "context", "deepseek"]);
		expect(CONFIG_DEFAULTS.orderByMode).toEqual({});
	});

	test("Exa answers first with highlights, date, cost, notices (and never warnings)", async () => {
		replies.exa = () =>
			exaOk(2, {
				notices: [{ code: "RESTRICTIONS_RELAXED", message: "Relaxed site filter." }],
				warnings: [{ code: "IGNORED_FIELD", message: "Developer-only warning." }],
			});
		const r = await run({ objective: "how stripe auth works" });
		expect(r.isError).toBe(false);
		expect(r.details.provider).toBe("exa");
		expect(r.details.cost).toBeCloseTo(0.007);
		expect(r.text).toContain("### Exa Doc 0\nhttps://exa.example.com/doc-0\n*2026-11-15*\n\nexa highlight 0");
		expect(r.text).toContain("[via Exa in ");
		expect(r.text).toContain("[Exa: Relaxed site filter.]");
		expect(r.text).not.toContain("Developer-only warning");
		expect(seen.exa[0].auth).toBe("Bearer exa-key");
		expect(seen.context).toHaveLength(0);
		expect(seen.deepseek).toHaveLength(0);
	});

	test("Exa 402 falls through to Context.dev and holds Exa for later calls", async () => {
		replies.exa = () => ({ status: 402, body: { requestId: "r", error: "Out of credits", tag: "X402_PAYMENT_REQUIRED" } });
		const first = await run({ objective: "x" });
		expect(first.details.provider).toBe("context");
		expect(first.text).toContain("via Context.dev");
		expect(first.text).toContain("(2 credits, 998 left)");
		expect(first.text).toContain("Exa: out of credits");

		const second = await run({ objective: "y" });
		expect(seen.exa).toHaveLength(1);
		expect(second.details.provider).toBe("context");
		expect(second.text).toContain("skipped until");
	});

	test("missing Exa key skips to Context.dev, and Context.dev failure falls through to DeepSeek", async () => {
		replies.context = () => ({ status: 402, body: { message: "Insufficient credits", error_code: "USAGE_EXCEEDED" } });
		const r = await run({ objective: "x" }, { CONTEXT_DEV_API_KEY: "ctx-key", DEEPSEEK_API_KEY: "ds-key" });
		expect(r.details.provider).toBe("deepseek");
		expect(r.text).toContain("via DeepSeek");
		expect(r.text).toContain("Exa: not configured — EXA_API_KEY is not set");
		expect(r.text).toContain("Context.dev: out of credits");
	});

	test("a hold belongs to the key that earned it: a new key is tried again", async () => {
		replies.exa = () => ({ status: 401, body: { requestId: "r", error: "bad key", tag: "UNAUTHORIZED" } });
		await run({ objective: "x" });
		replies.exa = () => exaOk();
		const r = await run({ objective: "x" }, { ...allKeys, EXA_API_KEY: "new-key" });
		expect(r.details.provider).toBe("exa");
		expect(seen.exa).toHaveLength(2);
	});

	test("a short 429 moves on without holding the provider", async () => {
		replies.exa = () => ({ status: 429, body: { error: "busy" }, headers: { "retry-after": "1" } });
		await run({ objective: "x" });
		replies.exa = () => exaOk();
		const r = await run({ objective: "x" });
		expect(r.details.provider).toBe("exa");
	});

	test("a slow provider times out and the next serves", async () => {
		replies.exa = () => ({ ...exaOk(), delayMs: 2500 });
		const r = await run({ objective: "x" });
		expect(r.details.provider).toBe("context");
		expect(r.text).toContain("Exa: timed out");
	});

	test("every provider failing returns one error naming each provider and fix", async () => {
		replies.context = () => ({ status: 402, body: { message: "Insufficient credits", error_code: "USAGE_EXCEEDED" } });
		replies.deepseek = () => ({ status: 500, body: { error: { message: "boom" } } });
		const r = await run({ objective: "x" }, { CONTEXT_DEV_API_KEY: "c", DEEPSEEK_API_KEY: "d" });
		expect(r.isError).toBe(true);
		expect(r.text).toContain("web_search failed on every provider:");
		expect(r.text).toContain("- Exa: not configured — EXA_API_KEY is not set");
		expect(r.text).toContain("- Context.dev: out of credits");
		expect(r.text).toContain("- DeepSeek: server error — HTTP 500: boom");
		expect(r.text).toContain("Set EXA_API_KEY in ~/.zshrc");
		expect(r.text).toContain("Top up Context.dev");
	});

	test("empty Exa falls through to Context.dev; empty Context.dev is final", async () => {
		replies.exa = () => exaOk(0);
		const first = await run({ objective: "x" });
		expect(first.details.provider).toBe("context");
		expect(first.text).toContain("Exa: no results");

		replies.context = () => ({ status: 200, body: { results: [] } });
		const none = await run({ objective: "y" });
		expect(none.isError).toBe(false);
		expect(none.text).toStartWith("(no results found)");
		expect(none.text).toContain("[Exa and Context.dev found no results]");
		expect(seen.deepseek).toHaveLength(0);
	});

	test("Context.dev concurrency cap skips the third in-flight call to DeepSeek", async () => {
		replies.context = () => ({ ...contextOk(), delayMs: 400 });
		const t = tool({ CONTEXT_DEV_API_KEY: "ctx-key", DEEPSEEK_API_KEY: "ds-key" });
		const results = await Promise.all([0, 1, 2].map((i) => t.execute("t", { objective: `x${i}` }, undefined, undefined, {})));
		expect(results.map((r: any) => r.details.provider).sort()).toEqual(["context", "context", "deepseek"]);
	});

	test("abort stops the chain instead of falling through", async () => {
		replies.exa = () => ({ ...exaOk(), delayMs: 1000 });
		const ac = new AbortController();
		setTimeout(() => ac.abort(), 100);
		const r = await run({ objective: "x" }, allKeys, ac.signal);
		expect(r.isError).toBe(true);
		expect(r.text).toContain("aborted");
		expect(seen.context).toHaveLength(0);
	});

	test("DeepSeek runs each search query, interleaves them, and dedupes URLs", async () => {
		replies.deepseek = (body) => (body.query.startsWith("alpha") ? deepseekOk("a") : deepseekOk("b"));
		const r = await run({ objective: "x", search_queries: ["alpha", "beta"] }, { DEEPSEEK_API_KEY: "ds-key" });
		const urls = r.text.match(/^https:\/\/\S+$/gm);
		expect(urls).toEqual(["https://a.example.org/one", "https://b.example.org/one", "https://a.example.org/two", "https://b.example.org/two"]);
		expect(r.details.cost).toBeCloseTo(0.0015);
		expect(r.text).toContain("*2026-10-01*");
	});
});

describe("provider request bodies", () => {
	const request = (over: Partial<SearchRequest> = {}): SearchRequest => ({
		objective: "find the thing",
		queries: [],
		maxResults: 10,
		mode: "one-shot",
		includeDomains: [],
		excludeDomains: [],
		languages: [],
		...over,
	});
	const call = (req: SearchRequest): ProviderCall => ({ request: req, key: "k", endpoint: "http://x", timeoutMs: 30_000 });

	test("Exa maps fast→lite, one-shot→auto, agentic→deep and respects lite restrictions", () => {
		const fast = exaBody(call(request({ mode: "fast", queries: ["specific term"], freshness: "week", country: "us", languages: ["en"] })));
		expect(fast.body).toMatchObject({
			type: "lite",
			query: "specific term",
			objective: "find the thing",
			numResults: 10,
			contents: { highlights: true },
			userLocation: "US",
		});
		expect(fast.body.startPublishedDate).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
		expect(fast.body.additionalQueries).toBeUndefined();
		expect((fast.body.contents as any).maxAgeHours).toBeUndefined();
		expect(fast.notes[0]).toContain("no language filter");

		const oneShotMulti = exaBody(call(request({ mode: "one-shot", queries: ["a", "b"] })));
		expect(oneShotMulti.body).toMatchObject({ type: "auto", query: "find the thing", contents: { highlights: true } });
		expect(oneShotMulti.body.additionalQueries).toBeUndefined();

		const deep = exaBody(call(request({ mode: "agentic", queries: ["angle one", "angle two"], includeDomains: ["docs.rs"], excludeDomains: ["medium.com"] })));
		expect(deep.body).toMatchObject({
			type: "deep",
			query: "find the thing",
			additionalQueries: ["angle one", "angle two"],
			includeDomains: ["docs.rs"],
			excludeDomains: ["medium.com"],
			contents: { highlights: true },
		});
	});

	test("Context.dev maps filters, passage size by mode, and reports unsupported languages", () => {
		const { body, notes } = contextBody(call(request({ freshness: "week", languages: ["en", "xx"], includeDomains: ["a.com", "no"] })));
		expect(body).toMatchObject({ freshness: "last_week", languages: ["en"], includeDomains: ["a.com"], highlightsOptions: { enabled: true, maxCharacters: 2000 } });
		expect(notes[0]).toContain("xx");
		expect(contextBody(call(request({ mode: "fast" }))).body.highlightsOptions).toBeUndefined();
	});

	test("DeepSeek keeps every operator inside 128 Unicode chars and reports dropped domains", () => {
		const notes: string[] = [];
		const many = Array.from({ length: 12 }, (_, i) => `site-number-${i}.example.com`);
		const q = deepseekQuery("a fairly long natural language question about something specific", call(request({ includeDomains: many, languages: ["en"] })), notes);
		expect([...q].length).toBeLessThanOrEqual(128);
		expect(q).toContain("lang:en");
		expect(q).toContain("site:site-number-0.example.com");
		expect(notes[0]).toMatch(/fit \d+ of 12 include_domains/);
	});
});

test("result links strip tracking parameters and bare numeric fragments", () => {
	expect(cleanUrl("https://bun.com/blog/bun-v1.4.1?utm_source=x&utm_medium=y&page=2#1")).toBe("https://bun.com/blog/bun-v1.4.1?page=2");
	expect(cleanUrl("https://medium.com/p/abc?source=post_page-----1")).toBe("https://medium.com/p/abc");
	expect(cleanUrl("https://docs.rs/tokio#select")).toBe("https://docs.rs/tokio#select");
});

test("arguments validate cleanly and aliases normalize", () => {
	expect(buildRequest({ objective: " " }, CONFIG_DEFAULTS)).toContain("objective is required");
	expect(buildRequest({ objective: "x", mode: "bogus" }, CONFIG_DEFAULTS)).toContain("mode must be one of");
	expect(buildRequest({ objective: "x", freshness: "hour" }, CONFIG_DEFAULTS)).toContain("freshness must be one of");
	expect(buildRequest({ objective: "x", languages: ["english"] }, CONFIG_DEFAULTS)).toContain('not "english"');
	expect(buildRequest({ objective: "x", country: "USA" }, CONFIG_DEFAULTS)).toContain('not "usa"');
	const req = buildRequest(
		{ objective: "x", include_domains: ["https://www.Stripe.com/docs/api", "github.com/"], max_results: 500 },
		CONFIG_DEFAULTS,
	) as SearchRequest;
	expect(req.includeDomains).toEqual(["stripe.com", "github.com"]);
	expect(req.maxResults).toBe(50);
});

const PINNED_TOOL_TEXT_SHA256 = "c799964dae47a956168c3729777cba1f60178ff1d5984ef23ef40194461dcb44";

test("the label, description and parameters in the cached prompt do not change", () => {
	const t = createWebSearchTool(CONFIG_DEFAULTS, { env: {} }) as any;
	const text = JSON.stringify({ label: t.label, description: t.description, parameters: t.parameters });
	expect(createHash("sha256").update(text).digest("hex")).toBe(PINNED_TOOL_TEXT_SHA256);
});

const fakeHit = (url: string, passage = "p"): Hit => ({ url, title: url, passages: [passage] });
const fakeResult = (urls: string[], passage?: string) => ({ hits: urls.map((u) => fakeHit(u, passage)), costUsd: 0.01, notes: [] });
const providerSet = (search: (id: ProviderId, call: ProviderCall) => Promise<ReturnType<typeof fakeResult>>): Record<ProviderId, SearchProvider> => ({
	exa: { ...createExaProvider(), search: (call) => search("exa", call) },
	context: { ...createContextProvider({ usdPerCredit: 0 }), search: (call) => search("context", call) },
	deepseek: { ...createDeepSeekProvider(), search: (call) => search("deepseek", call) },
});
const fakeTool = (providers: Record<ProviderId, SearchProvider>, now: () => number = Date.now) =>
	createWebSearchTool(config, { env: allKeys, health, providers, now }) as any;

describe("total time limit, reuse cache, domain checks, and text cap", () => {
	const request: SearchRequest = { objective: "x", queries: [], maxResults: 10, mode: "one-shot", includeDomains: [], excludeDomains: [], languages: [] };

	test("total deadline caps provider timeouts and skips remaining providers", async () => {
		let clock = 1_000_000;
		const timeouts: number[] = [];
		const providers = providerSet(async (id, call) => {
			timeouts.push(call.timeoutMs);
			clock += 44_500;
			throw new ProviderError("unavailable", `${id} down`);
		});
		const opts: ChainOptions = {
			order: ["exa", "context", "deepseek"],
			providers,
			keys: { exa: "k", context: "k", deepseek: "k" },
			endpoints: { exa: "http://e", context: "http://c", deepseek: "http://d" },
			timeoutMs: { exa: 45_000, context: 30_000, deepseek: 15_000 },
			health,
			now: () => clock,
			deadlineAt: clock + 45_000,
		};
		const r = await searchWithFallback(request, opts);
		expect(timeouts).toEqual([45_000]);
		expect(r.attempts.map((a) => [a.provider, a.outcome])).toEqual([["exa", "failed"], ["context", "skipped"]]);
	});

	test("identical searches within 30 s share one call and reuse the answer at zero cost", async () => {
		let clock = 1_000_000;
		let calls = 0;
		const t = fakeTool(providerSet(async () => (calls++, fakeResult(["https://a.com/1"]))), () => clock);
		const first = await runOn(t, { objective: "same" });
		clock += 29_999;
		const second = await runOn(t, { objective: "same" });
		expect(calls).toBe(1);
		expect(second.text).toContain("[reused the result of an identical search from the last 30 s]");
		expect(first.details.cost).toBe(0.01);
		expect(second.details.cost).toBe(0);
		clock += 1;
		await runOn(t, { objective: "same" });
		expect(calls).toBe(2);
	});

	test("domain filters are enforced on provider answers", async () => {
		replies.exa = () => ({
			status: 200,
			body: {
				results: [
					{ url: "https://docs.example.com/a", title: "A", highlights: ["h"] },
					{ url: "https://other.org/b", title: "B", highlights: ["h"] },
				],
			},
		});
		const r = await run({ objective: "x", include_domains: ["example.com"] });
		expect(r.text).toContain("https://docs.example.com/a");
		expect(r.text).not.toContain("https://other.org/b");
		expect(r.text).toContain("dropped 1 result outside the requested domains");
	});

	test("oversized output is capped cleanly at 30,000 characters", () => {
		const bigHits = Array.from({ length: 12 }, (_, i) => fakeHit(`https://a.com/${i}`, `${i}`.repeat(4000)));
		const { text, headerLineIndices } = formatCappedHits(bigHits);
		expect(text.length).toBeLessThanOrEqual(30_000);
		expect(text).toContain("[results cut at 30,000 characters");
		expect(headerLineIndices.length).toBeGreaterThan(0);
		expect(headerLineIndices.length).toBeLessThan(12);
	});
});
