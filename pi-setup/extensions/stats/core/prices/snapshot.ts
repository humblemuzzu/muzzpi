import { CURATED } from "./data";
import snapshot from "./snapshot.json";
import type { CatalogCard } from "./types";

/**
 * The public catalogs as of `generated`, bundled so pricing works offline and on first start. Rebuilt by
 * `bun scripts/prices.ts snapshot` in packages/bridge.
 */
interface SnapshotFile {
	readonly generated: string;
	readonly cards: Readonly<Record<string, CatalogCard>>;
}

const file = snapshot as unknown as SnapshotFile;

export const SNAPSHOT_GENERATED: string = file.generated;

export function bundledCatalog(): Map<string, CatalogCard> {
	return new Map(Object.entries(file.cards));
}

function fnv1a(text: string): string {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
	return (h >>> 0).toString(36);
}

/** Changes whenever the curated prices or the bundled catalog do: costs computed under another version are stale. */
export const PRICES_VERSION: string = fnv1a(
	`${JSON.stringify(file.cards)}|${JSON.stringify(CURATED, (_key, value) => (typeof value === "function" ? String(value) : value))}`,
);
