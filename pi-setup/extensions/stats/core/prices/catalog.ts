import { canonicalProvider } from "../normalize";
import type { CatalogCard, CatalogSpeed, CatalogTier } from "./types";

/**
 * Public price catalogs → cards keyed `provider/model`. Only the providers that sell per token under their own
 * name are kept: a cloud reseller (Bedrock, Azure, Vertex partner models) prices regionally and would shadow the
 * vendor's own row.
 */

export const LITELLM_URL =
	"https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
export const MODELS_DEV_URL = "https://models.dev/api.json";

const LITELLM_PROVIDERS = new Set([
	"anthropic",
	"openai",
	"gemini",
	"vertex_ai-language-models",
	"xai",
	"deepseek",
	"zai",
	"moonshot",
	"minimax",
	"mistral",
	"dashscope",
	"openrouter",
	"opencode_go",
]);

const MODELS_DEV_PROVIDERS = new Set([
	"anthropic",
	"openai",
	"google",
	"xai",
	"deepseek",
	"zai",
	"zhipuai",
	"moonshotai",
	"minimax",
	"mistral",
	"alibaba",
	"openrouter",
	"opencode",
	"opencode-go",
]);

/** Second listings of a vendor (Vertex for Gemini, China's Zhipu for Z.ai): used only where the first has no row. */
const SECONDARY = new Set(["vertex_ai-language-models", "zhipuai"]);

/** Vendors whose long-context rates start at the threshold itself; every other catalog tier starts above it. */
const INCLUSIVE_THRESHOLD = new Set(["xai"]);

type Json = Record<string, unknown>;

/** USD per million tokens, rounded to a billionth of a dollar so per-token floats (1e-7 × 1e6) read as written. */
function rate(value: unknown, perToken: boolean): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
	return Math.round((perToken ? value * 1e6 : value) * 1e9) / 1e9;
}

/** The model's own id: routers list `vendor/model`, and agents record the id with or without the vendor. */
function modelKey(vendor: string, id: string): string {
	return `${vendor}/${id.replace(/^.*\//, "").toLowerCase()}`;
}

function fromPrompt(vendor: string, threshold: number): number {
	return INCLUSIVE_THRESHOLD.has(vendor) ? threshold : threshold + 1;
}

function defined<T extends object>(o: T): T {
	return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function litellmTiers(e: Json, vendor: string): CatalogTier[] {
	const thresholds = new Set<number>();
	for (const key of Object.keys(e)) {
		const m = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(key);
		if (m) thresholds.add(Number(m[1]) * 1000);
	}
	const tiers: CatalogTier[] = [];
	for (const threshold of [...thresholds].sort((a, b) => a - b)) {
		const k = `_above_${threshold / 1000}k_tokens`;
		const input = rate(e[`input_cost_per_token${k}`], true);
		const output = rate(e[`output_cost_per_token${k}`], true);
		if (input === undefined || output === undefined) continue;
		tiers.push(
			defined({
				fromPrompt: fromPrompt(vendor, threshold),
				input,
				output,
				cacheRead: rate(e[`cache_read_input_token_cost${k}`], true),
				cacheWrite5m: rate(e[`cache_creation_input_token_cost${k}`], true),
				cacheWrite1h: rate(e[`cache_creation_input_token_cost_above_1hr${k}`], true),
			}),
		);
	}
	return tiers;
}

function litellmSpeed(e: Json, suffix: "_priority" | "_flex"): CatalogSpeed | undefined {
	const input = rate(e[`input_cost_per_token${suffix}`], true);
	const output = rate(e[`output_cost_per_token${suffix}`], true);
	if (input === undefined || output === undefined) return undefined;
	return defined({ input, output, cacheRead: rate(e[`cache_read_input_token_cost${suffix}`], true) });
}

/** LiteLLM's `model_prices_and_context_window.json`, prices per token. */
export function parseLitellm(body: Json): Map<string, CatalogCard> {
	const out = new Map<string, CatalogCard>();
	for (const [rawKey, value] of Object.entries(body)) {
		if (!value || typeof value !== "object" || rawKey === "sample_spec") continue;
		const e = value as Json;
		const provider = typeof e.litellm_provider === "string" ? e.litellm_provider : "";
		if (!LITELLM_PROVIDERS.has(provider)) continue;
		const input = rate(e.input_cost_per_token, true);
		const output = rate(e.output_cost_per_token, true);
		if (input === undefined || output === undefined) continue;
		const vendor = canonicalProvider(provider);
		const key = modelKey(vendor, rawKey);
		if (SECONDARY.has(provider) && out.has(key)) continue;
		const tiers = litellmTiers(e, vendor);
		out.set(
			key,
			defined({
				input,
				output,
				cacheRead: rate(e.cache_read_input_token_cost, true),
				cacheWrite5m: rate(e.cache_creation_input_token_cost, true),
				cacheWrite1h: rate(e.cache_creation_input_token_cost_above_1hr, true),
				tiers: tiers.length ? tiers : undefined,
				fast: litellmSpeed(e, "_priority"),
				flex: litellmSpeed(e, "_flex"),
			}),
		);
	}
	return out;
}

function modelsDevTiers(cost: Json, vendor: string): CatalogTier[] {
	const raw = Array.isArray(cost.tiers) ? cost.tiers : [];
	const tiers: CatalogTier[] = [];
	for (const t of raw as Json[]) {
		const tier = t?.tier as Json | undefined;
		const size = typeof tier?.size === "number" ? tier.size : undefined;
		const input = rate(t?.input, false);
		const output = rate(t?.output, false);
		if (tier?.type !== "context" || size === undefined || input === undefined || output === undefined) continue;
		tiers.push(
			defined({
				fromPrompt: fromPrompt(vendor, size),
				input,
				output,
				cacheRead: rate(t.cache_read, false),
				cacheWrite5m: rate(t.cache_write, false),
			}),
		);
	}
	return tiers.sort((a, b) => a.fromPrompt - b.fromPrompt);
}

/** models.dev's `api.json`, prices per million tokens. Deprecated rows still price the history that used them. */
export function parseModelsDev(body: Json): Map<string, CatalogCard> {
	const out = new Map<string, CatalogCard>();
	for (const [providerKey, value] of Object.entries(body)) {
		if (!MODELS_DEV_PROVIDERS.has(providerKey)) continue;
		const models = (value as Json | undefined)?.models;
		if (!models || typeof models !== "object") continue;
		const vendor = canonicalProvider(providerKey);
		for (const [modelId, model] of Object.entries(models as Json)) {
			const cost = (model as Json | undefined)?.cost as Json | undefined;
			const input = rate(cost?.input, false);
			const output = rate(cost?.output, false);
			if (!cost || input === undefined || output === undefined) continue;
			const key = modelKey(vendor, modelId);
			if (SECONDARY.has(providerKey) && out.has(key)) continue;
			const tiers = modelsDevTiers(cost, vendor);
			out.set(
				key,
				defined({
					input,
					output,
					cacheRead: rate(cost.cache_read, false),
					cacheWrite5m: rate(cost.cache_write, false),
					tiers: tiers.length ? tiers : undefined,
				}),
			);
		}
	}
	return out;
}

/** LiteLLM over models.dev: LiteLLM carries the one-hour writes and every tier; models.dev fills the models it lacks. */
export function mergeCatalogs(
	litellm: Map<string, CatalogCard>,
	modelsDev: Map<string, CatalogCard>,
): Map<string, CatalogCard> {
	const out = new Map(modelsDev);
	for (const [key, card] of litellm) out.set(key, card);
	return new Map([...out].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}
