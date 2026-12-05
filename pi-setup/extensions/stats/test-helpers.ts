import type { CatalogCard } from "./core/prices/types";
import { PriceBook } from "./pricing";
import { emptyRecord, type Harness, type Role, type SessionRecord } from "./record";
import type { FileSpec, LineEnv } from "./sources/files";

export const MIN = 60_000;
export const T0 = new Date(2026, 9, 10, 9, 0, 0).getTime();
export const iso = (ms: number) => new Date(ms).toISOString();

const card = (input: number, output: number, cacheRead: number, cacheWrite5m: number, extra: Partial<CatalogCard> = {}): CatalogCard => ({ input, output, cacheRead, cacheWrite5m, ...extra });

/** A small catalog and no vendor pages, so every price a test sees is one of these. USD per million tokens. */
export const PRICES = new PriceBook(
	[],
	new Map<string, CatalogCard>([
		["anthropic/claude-opus-5", card(5, 25, 0.5, 6.25)],
		["anthropic/claude-sonnet-5", card(3, 15, 0.3, 3.75)],
		["openai/gpt-6", card(2, 10, 0.2, 0, { tiers: [{ fromPrompt: 272_001, input: 4, output: 15, cacheRead: 0.4, cacheWrite5m: 0 }], fast: { input: 4, output: 20, cacheRead: 0.4 } })],
		["openai-codex/gpt-6", card(0, 0, 0, 0)],
		["opencode/gpt-6-codex", card(1, 8, 0.1, 0)],
		["opencode/big-pickle", card(0, 0, 0, 0)],
		["zai/glm-6", card(1, 4, 0.2, 0)],
		["zai-coding-cn/glm-6", card(0, 0, 0, 0)],
		["moonshotai/kimi-k3", card(0.6, 2.5, 0.15, 0)],
	]),
);

export function env(seen = new Map<string, string>(), parentExists: (p: string) => boolean = () => false): LineEnv {
	return { prices: PRICES, seen, parentExists };
}

/** Feeds `lines` to a spec the way the file reader does, then finishes the record. */
export function readLines(spec: FileSpec, file: string, lines: string[], e: LineEnv = env()): SessionRecord {
	const rec = spec.create(file);
	for (const l of lines) spec.line(rec, Buffer.from(l), e);
	spec.finish(rec);
	return rec;
}

export function bare(harness: Harness, id: string, role: Role = "session"): SessionRecord {
	const r = emptyRecord(harness, `/src/${id}`, role);
	r.id = id;
	r.key = `${harness}:${id}`;
	return r;
}
