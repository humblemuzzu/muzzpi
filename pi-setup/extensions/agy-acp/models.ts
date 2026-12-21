import type { ModelCost } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { resolveAgyBinary, runAgyCommand } from "./process";

export const AGY_PROVIDER_ID = "antigravity";
export const AGY_API_ID = "antigravity-acp";

// Gemini's 1M context window compacts at AGY's hard 75% ceiling (786,432 tokens).
export const GEMINI_CONTEXT_WINDOW = 1_048_576;
export const GEMINI_COMPACT_CEILING = 786_432;
export const GEMINI_COMPACT_RESERVE_TOKENS = GEMINI_CONTEXT_WINDOW - GEMINI_COMPACT_CEILING;

const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type AgyEffort = (typeof EFFORT_LEVELS)[number];

const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// Upstream earendil-works/pi official API-equivalent rates ($/1M tokens, from google.json & anthropic.json).
// Models with no published API rate (e.g. gemini-helium) stay at ZERO_COST unless found in Pi's live catalog.
const CATALOG_COST_FALLBACKS: Record<string, ModelCost> = {
	"gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
	"gemini-4-carbon": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
	"gemini-helium": { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	"gemini-4-hydrogen": { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
	"gemini-4-argon": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
	"gemini-3.5-flash-lite": { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
	"gemini-3.1-pro-preview": {
		input: 2,
		output: 12,
		cacheRead: 0.2,
		cacheWrite: 0,
		tiers: [{ inputTokensAbove: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 }],
	} as ModelCost,
	"gemini-pro-orchestrator-neon": { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
	"gemini-pro-orchestrator": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
};

// Matches upstream earendil-works/pi google-ai-ultra.ts inputLimits (100 MB request, 3,600 images).
export const GEMINI_INPUT_LIMITS = {
	maxRequestBytes: 100 * 1024 * 1024,
	images: {
		maxPerRequest: 3600,
		resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4_718_592, jpegQuality: 80 },
	},
};

export type CatalogCostLookup = (provider: string, modelId: string) => { cost?: ModelCost; inputLimits?: unknown } | undefined;

export function resolveModelCost(modelId: string, lookup?: CatalogCostLookup): ModelCost {
	const directProvider = modelId.startsWith("claude-") ? "anthropic" : "google";
	const canonicalId =
		modelId === "gemini-pro-orchestrator-neon"
			? "gemini-4-neon"
			: modelId === "gemini-pro-orchestrator"
				? "gemini-4-carbon"
				: modelId;
	const fromCatalog = lookup?.(directProvider, canonicalId)?.cost;
	if (fromCatalog && (fromCatalog.input > 0 || fromCatalog.output > 0)) {
		return { ...fromCatalog };
	}
	const fallback = CATALOG_COST_FALLBACKS[modelId] ?? CATALOG_COST_FALLBACKS[canonicalId];
	return fallback ? { ...fallback } : { ...ZERO_COST };
}

const EFFORT_SUFFIX_RE = /^(.*?)-(minimal|low|medium|high|xhigh|max)$/;
const DISPLAY_EFFORT_RE = /\s*\((?:Minimal|Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;

export interface DiscoveredModel {
	id: string;
	name: string;
	efforts: AgyEffort[];
	contextWindow: number;
	maxTokens: number;
}

export const SEED_MODELS: readonly DiscoveredModel[] = [
	{
		id: "gemini-4-neon",
		name: "Gemini Neon",
		efforts: ["low", "medium", "high", "xhigh"],
		contextWindow: GEMINI_CONTEXT_WINDOW,
		maxTokens: 65_536,
	},
	{
		id: "gemini-4-carbon",
		name: "Gemini Carbon",
		efforts: ["low", "medium", "high"],
		contextWindow: GEMINI_CONTEXT_WINDOW,
		maxTokens: 65_536,
	},
	{
		id: "gemini-helium",
		name: "Gemini Helium",
		efforts: ["low", "medium", "high", "xhigh"],
		contextWindow: GEMINI_CONTEXT_WINDOW,
		maxTokens: 65_536,
	},
	{
		id: "gemini-4-hydrogen",
		name: "Gemini Hydrogen",
		efforts: ["low", "medium", "high", "xhigh"],
		contextWindow: GEMINI_CONTEXT_WINDOW,
		maxTokens: 65_536,
	},
	{
		id: "gemini-pro-orchestrator-neon",
		name: "Orchestrator (Neon)",
		efforts: [],
		contextWindow: GEMINI_CONTEXT_WINDOW,
		maxTokens: 65_536,
	},
	{
		id: "gemini-pro-orchestrator",
		name: "Orchestrator (Carbon)",
		efforts: [],
		contextWindow: GEMINI_CONTEXT_WINDOW,
		maxTokens: 65_536,
	},
];

function guessLimits(modelId: string): { contextWindow: number; maxTokens: number } {
	if (modelId.startsWith("claude-")) {
		return { contextWindow: 1_000_000, maxTokens: 128_000 };
	}
	return { contextWindow: GEMINI_CONTEXT_WINDOW, maxTokens: 65_536 };
}

export function buildThinkingLevelMap(
	efforts: readonly AgyEffort[],
): Record<string, string | null> | undefined {
	if (efforts.length === 0) return undefined;
	const has = new Set<string>(efforts);
	const map: Record<string, string | null> = {
		off: null,
	};
	for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
		map[level] = has.has(level) ? level : null;
	}
	return map;
}

export function mapThinkingLevelToAcp(
	requested: string | undefined,
	available: readonly string[],
): string | undefined {
	if (!requested || available.length === 0) return undefined;
	const normalized = requested.toLowerCase();
	if (available.includes(normalized)) return normalized;
	const fallbacks: Record<string, readonly string[]> = {
		off: ["minimal", "low", "medium"],
		minimal: ["minimal", "low", "medium"],
		low: ["low", "minimal", "medium"],
		medium: ["medium", "low", "high"],
		high: ["high", "medium", "xhigh"],
		xhigh: ["xhigh", "high", "medium"],
		max: ["max", "xhigh", "high", "medium"],
	};
	const candidates = fallbacks[normalized] ?? [];
	return candidates.find((c) => available.includes(c));
}

export function stripEffortSuffix(modelId: string): string {
	return modelId.replace(EFFORT_SUFFIX_RE, "$1");
}

export function toProviderModels(
	models: readonly DiscoveredModel[],
	lookup?: CatalogCostLookup,
): ProviderModelConfig[] {
	return models.map((m) => {
		const thinkingLevelMap = buildThinkingLevelMap(m.efforts);
		const isClaude = m.id.startsWith("claude-");
		const inputLimits = isClaude
			? lookup?.("anthropic", m.id)?.inputLimits
			: GEMINI_INPUT_LIMITS;
		return {
			id: m.id,
			name: `${m.name} (AGY ACP)`,
			reasoning: m.efforts.length > 0,
			input: ["text", "image"] as ("text" | "image")[],
			cost: resolveModelCost(m.id, lookup),
			contextWindow: m.contextWindow,
			maxTokens: m.maxTokens,
			...(inputLimits ? { inputLimits } : {}),
			...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		} as ProviderModelConfig;
	});
}

export function parseAgyModelsOutput(raw: string): DiscoveredModel[] {
	// Strip ANSI escapes and spinner carriage-return frames from `agy models`.
	const cleaned = raw
		.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
		.split(/\r?\n/)
		.map((line) => {
			const cr = line.lastIndexOf("\r");
			return (cr >= 0 ? line.slice(cr + 1) : line).trim();
		})
		.filter(Boolean);

	const grouped = new Map<string, DiscoveredModel>();
	for (const line of cleaned) {
		const match = /^([a-z0-9][a-z0-9._-]+)\s{2,}(.+)$/.exec(line);
		if (!match) continue;
		const slug = match[1]!;
		const label = match[2]!.trim();
		const suffix = EFFORT_SUFFIX_RE.exec(slug);
		const baseId = suffix ? suffix[1]! : slug;
		const effort = suffix ? (suffix[2] as AgyEffort) : undefined;
		const baseName = label.replace(DISPLAY_EFFORT_RE, "").trim() || baseId;
		const limits = guessLimits(baseId);

		let entry = grouped.get(baseId);
		if (!entry) {
			entry = {
				id: baseId,
				name: baseName,
				efforts: [],
				contextWindow: limits.contextWindow,
				maxTokens: limits.maxTokens,
			};
			grouped.set(baseId, entry);
		}
		if (effort && !entry.efforts.includes(effort)) {
			entry.efforts.push(effort);
		}
	}

	const order = new Map<string, number>(EFFORT_LEVELS.map((e, i) => [e, i]));
	for (const entry of grouped.values()) {
		entry.efforts.sort((a, b) => (order.get(a) ?? 99) - (order.get(b) ?? 99));
	}
	return [...grouped.values()];
}

export async function fetchAgyModels(
	binary = resolveAgyBinary(),
	timeoutMs = 15_000,
): Promise<DiscoveredModel[]> {
	const res = await runAgyCommand(["models"], { binary, timeoutMs });
	if (!res.ok) {
		throw res.error ?? new Error("`agy models` failed");
	}
	const parsed = parseAgyModelsOutput(res.stdout);
	return parsed.length > 0 ? parsed : [...SEED_MODELS];
}
