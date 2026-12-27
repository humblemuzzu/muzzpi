/**
 * The /model picker's named scopes. The picker file is replaced wholesale on every
 * pi update, so this runs the deployed selector itself: every scope in the repo's
 * model-scopes.json must become its own Tab stop, listing exactly its ids.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const PI = path.join(import.meta.dir, "node_modules/@earendil-works/pi-coding-agent/dist");
const SCOPES: Record<string, string[]> = JSON.parse(
	fs.readFileSync(path.join(import.meta.dir, "../../model-scopes.json"), "utf8"),
);
const ALL = [...new Set([...Object.values(SCOPES).flat(), "anthropic/claude-opus-5-5"])];

const { initTheme } = await import(path.join(PI, "modes/interactive/theme/theme.js"));
initTheme();
const { ModelSelectorComponent } = await import(path.join(PI, "modes/interactive/components/model-selector.js"));

function picker(available: string[]) {
	const items = available.map((entry) => {
		const at = entry.indexOf("/");
		const provider = entry.slice(0, at);
		const id = entry.slice(at + 1);
		return { provider, id, name: id, model: { provider, id, name: id } };
	});
	const c: any = Object.create(ModelSelectorComponent.prototype);
	Object.assign(c, {
		scopedModels: [],
		scopedModelItems: [],
		scopeModelItems: new Map(),
		scopeNames: [],
		scope: "all",
		currentModel: { provider: "anthropic", id: "claude-opus-5-5" },
		defaultModel: undefined,
		selectedIndex: 0,
		filteredModels: [],
		activeModels: [],
		searchInput: { getValue: () => "" },
		listContainer: { clear() {}, addChild() {} },
	});
	c.modelRuntime = { getAvailableSnapshot: () => items.map((item) => item.model), getModel: () => undefined };
	c.allModels = c.sortModels(items);
	c.loadModelsFromSnapshot();
	return c;
}

test("one Tab stop per scope, each listing exactly its own ids in listed order", () => {
	const c = picker(ALL);
	expect(c.scopeNames).toEqual(Object.keys(SCOPES));
	for (const [name, ids] of Object.entries(SCOPES)) {
		c.setScope(name);
		expect(c.scope).toBe(name);
		const shown = c.filteredModels.map((item: any) => `${item.provider}/${item.id}`);
		expect(shown).toEqual(ids);
	}
});

test("Tab cycles all → every scope → all, without counting models twice", () => {
	const c = picker(ALL);
	const seen = [c.scope];
	for (let i = 0; i < Object.keys(SCOPES).length + 1; i++) {
		c.handleInput("\t");
		seen.push(c.scope);
	}
	expect(seen).toEqual(["all", ...Object.keys(SCOPES), "all"]);
	expect(c.filteredModels.length).toBe(new Set(ALL).size);
});

test("a scope whose models are unavailable is not offered, and a stale selection falls back to all", () => {
	const available = ALL.filter((entry) => !entry.startsWith("opencode-go/"));
	const c = picker(ALL);
	c.setScope("opencode");
	c.modelRuntime = { getAvailableSnapshot: () => available.map((entry) => {
		const at = entry.indexOf("/");
		const provider = entry.slice(0, at);
		const id = entry.slice(at + 1);
		return { provider, id, name: id };
	}), getModel: () => undefined };
	c.loadModelsFromSnapshot();
	expect(c.scopeNames).not.toContain("opencode");
	expect(c.scope).toBe("all");
	expect(c.activeModels.length).toBe(available.length);
});
