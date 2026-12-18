import { modelLabel } from "../tools/lib/model-labels";

export const PROVIDER_ID = "fireworks";
export const AUTO_ID = "auto";
const MODEL_SUFFIXES = /^(.+)-(?:fast|ultrafast|turbo)$/;

export interface ServedPair {
	chosen: string;
	label: string;
	served: string;
}

export interface SelectedModel {
	provider?: string;
	id?: string;
	name?: string;
}

interface MessageLike {
	role?: string;
	provider?: string;
	model?: string;
	responseModel?: unknown;
	stopReason?: string;
}

export function shortModelId(id: unknown): string {
	if (typeof id !== "string") return "";
	return (id.split("/").filter(Boolean).at(-1) ?? "").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
}

export function isSameModel(chosen: string, served: string): boolean {
	return served === chosen || chosen.match(MODEL_SUFFIXES)?.[1] === served;
}

export function selectionLabel(chosen: string): string {
	return chosen === AUTO_ID ? "Nexus Auto" : chosen;
}

function displaySelected(selected: SelectedModel | undefined, chosen: string): string {
	const name = typeof selected?.name === "string" ? selected.name.trim() : "";
	if (chosen === AUTO_ID) return name || "Nexus Auto";
	if (name) return name;
	return modelLabel(selected) ?? chosen;
}

/**
 * The selected Fireworks model and the model that served it, from the newest
 * assistant answer to that selection; undefined when they are the same model
 * (a pinned model, or a Fast / Ultra-fast router of it) or nothing answered yet.
 */
export function servedModel(selected: SelectedModel | undefined, messages: readonly MessageLike[]): ServedPair | undefined {
	if (!selected || selected.provider !== PROVIDER_ID || typeof selected.id !== "string") return undefined;
	const chosen = shortModelId(selected.id);
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!message || message.role !== "assistant") continue;
		const served = shortModelId(message.responseModel);
		if (!served && (message.stopReason === "error" || message.stopReason === "aborted")) continue;
		if (message.provider !== selected.provider || message.model !== selected.id) return undefined;
		return served && !isSameModel(chosen, served) ? { chosen, label: displaySelected(selected, chosen), served } : undefined;
	}
	return undefined;
}

export function servedStatus(selected: SelectedModel | undefined, messages: readonly MessageLike[]): string | undefined {
	const pair = servedModel(selected, messages);
	return pair ? `${pair.label} → ${pair.served}` : undefined;
}

/** What the footer names for a Fireworks selection: `auto` or a router shows what served it, a pinned model its short name. */
export function statusLabel(selected: SelectedModel | undefined, messages: readonly MessageLike[]): string | undefined {
	if (!selected || selected.provider !== PROVIDER_ID || typeof selected.id !== "string") return undefined;
	const pair = servedModel(selected, messages);
	if (pair) return `${pair.label} → ${pair.served}`;
	return displaySelected(selected, shortModelId(selected.id));
}

/** The footer line, with the last turn's generated tokens per second when known. */
export function formatStatus(
	selected: SelectedModel | undefined,
	messages: readonly MessageLike[],
	tps?: number,
): string | undefined {
	const label = statusLabel(selected, messages);
	if (!label) return undefined;
	if (typeof tps !== "number" || !Number.isFinite(tps) || tps <= 0) return label;
	return `${label} · ${Math.round(tps).toLocaleString("en-US")} t/s`;
}
