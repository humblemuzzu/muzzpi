import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { resolveAgyBinary, runAgyCommand } from "./process";

export const AGY_PROVIDER_ID = "antigravity";
export const AGY_API_ID = "antigravity-acp";

// Gemini's 1M context window compacts at AGY's hard 75% ceiling (786,432 tokens).
export const GEMINI_CONTEXT_WINDOW = 1_048_576;
export const GEMINI_COMPACT_CEILING = 786_432;
export const GEMINI_COMPACT_RESERVE_TOKENS = GEMINI_CONTEXT_WINDOW - GEMINI_COMPACT_CEILING;

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type AgyEffort = (typeof EFFORT_LEVELS)[number];

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

const EFFORT_SUFFIX_RE = /^(.*?)-(low|medium|high|xhigh|max)$/;
const DISPLAY_EFFORT_RE = /\s*\((?:Low|Medium|High|XHigh|Extra|Max)\)\s*$/i;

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
		name: "Gemini 4 Neon",
		efforts: ["low", "medium", "high", "xhigh"],
		contextWindow: GEMINI_CONTEXT_WINDOW,
		maxTokens: 65_536,
	},
	{
		id: "gemini-4-carbon",
		name: "Gemini 4 Carbon",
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
		name: "Gemini 4 Hydrogen",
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
		minimal: null,
	};
	for (const level of ["low", "medium", "high", "xhigh", "max"] as const) {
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
		off: ["low", "medium"],
		minimal: ["low", "medium"],
		low: ["low", "medium"],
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

export function toProviderModels(models: readonly DiscoveredModel[]): ProviderModelConfig[] {
	return models.map((m) => {
		const thinkingLevelMap = buildThinkingLevelMap(m.efforts);
		return {
			id: m.id,
			name: `${m.name} (AGY ACP)`,
			reasoning: m.efforts.length > 0,
			input: ["text", "image"] as ("text" | "image")[],
			cost: { ...ZERO_COST },
			contextWindow: m.contextWindow,
			maxTokens: m.maxTokens,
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
