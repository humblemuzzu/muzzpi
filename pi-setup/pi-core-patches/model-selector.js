import { modelsAreEqual } from "@earendil-works/pi-ai";
import { Container, fuzzyFilter, getKeybindings, getSelectPageIndex, Input, Spacer, Text, } from "@earendil-works/pi-tui";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { refreshModelCatalogs } from "../model-catalog-refresh.js";
import { getDistinctModelName, getModelSearchPenalty, getModelSelectorSearchText } from "../model-search.js";
import { theme } from "../theme/theme.js";
import { DynamicBorder } from "./dynamic-border.js";
import { keyDisplayText, keyHint } from "./keybinding-hints.js";
const MAX_VISIBLE = 10;
// LOCAL PATCH (muzzpi): named model scopes, read from <agent dir>/model-scopes.json as
// {"<tab>": ["provider/model", ...]}. Each tab with listed models follows "scoped" in Tab's
// cycle, in the order listed. Without the file the picker has stock's two scopes; the old
// single-list opencode-scope.json still works as the "opencode" tab.
const MODEL_SCOPES = (() => {
    const scopes = new Map();
    const read = (name) => {
        try {
            return JSON.parse(readFileSync(join(homedir(), ".pi", "agent", name), "utf8"));
        }
        catch {
            return undefined;
        }
    };
    const parsed = read("model-scopes.json");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [name, ids] of Object.entries(parsed)) {
            if (Array.isArray(ids))
                scopes.set(name, new Set(ids.filter((entry) => typeof entry === "string")));
        }
    }
    if (scopes.size === 0) {
        const legacy = read("opencode-scope.json");
        if (Array.isArray(legacy))
            scopes.set("opencode", new Set(legacy.filter((entry) => typeof entry === "string")));
    }
    return scopes;
})();
/**
 * Component that renders a model selector with search
 */
export class ModelSelectorComponent extends Container {
    capturesViewportInput = true;
    searchInput;
    // Focusable implementation - propagate to searchInput for IME cursor positioning
    _focused = false;
    get focused() {
        return this._focused;
    }
    set focused(value) {
        this._focused = value;
        this.searchInput.focused = value;
    }
    listContainer;
    allModels = [];
    scopedModelItems = [];
    scopeModelItems = new Map();
    scopeNames = [];
    activeModels = [];
    filteredModels = [];
    selectedIndex = 0;
    currentModel;
    modelRuntime;
    onSelectCallback;
    onSelectAsDefaultCallback;
    onCancelCallback;
    errorMessage;
    refreshStatusMessage = "Refreshing model catalogs…";
    refreshStatusSuccess = false;
    tui;
    scopedModels;
    defaultModel;
    scope = "all";
    scopeText;
    scopeHintText;
    refreshAbortController = new AbortController();
    refreshTimeout;
    closed = false;
    constructor(tui, currentModel, modelRuntime, scopedModels, onSelect, onCancel, initialSearchInput, onSelectAsDefault, defaultModel) {
        super();
        this.tui = tui;
        this.currentModel = currentModel;
        this.modelRuntime = modelRuntime;
        this.scopedModels = scopedModels;
        this.defaultModel = defaultModel;
        this.scope = scopedModels.length > 0 ? "scoped" : "all";
        this.onSelectCallback = onSelect;
        this.onSelectAsDefaultCallback = onSelectAsDefault;
        this.onCancelCallback = onCancel;
        // Add top border
        this.addChild(new DynamicBorder());
        this.addChild(new Spacer(1));
        // Add hint about model filtering
        if (scopedModels.length > 0 || MODEL_SCOPES.size > 0) {
            this.scopeText = new Text(this.getScopeText(), 0, 0);
            this.addChild(this.scopeText);
            this.scopeHintText = new Text(this.getScopeHintText(), 0, 0);
            this.addChild(this.scopeHintText);
        }
        else {
            const hintText = "Only showing models from configured providers. Use /login to add providers.";
            this.addChild(new Text(theme.fg("warning", hintText), 0, 0));
        }
        this.addChild(new Spacer(1));
        // Create search input
        this.searchInput = new Input();
        if (initialSearchInput) {
            this.searchInput.setValue(initialSearchInput);
        }
        this.searchInput.onSubmit = () => {
            // Enter on search input selects the first filtered item
            if (this.filteredModels[this.selectedIndex]) {
                this.handleSelect(this.filteredModels[this.selectedIndex].model);
            }
        };
        this.addChild(this.searchInput);
        this.addChild(new Spacer(1));
        // Create list container
        this.listContainer = new Container();
        this.addChild(this.listContainer);
        this.addChild(new Spacer(1));
        // Hint
        if (this.onSelectAsDefaultCallback) {
            this.addChild(new Text(theme.fg("dim", `  ${keyDisplayText("tui.select.confirm")} to select · ${keyDisplayText("app.models.save")} to set as default · ${keyDisplayText("tui.select.cancel")} to cancel`), 0, 0));
        }
        // Add bottom border
        this.addChild(new DynamicBorder());
        // Render the current snapshot immediately, then refresh in the background.
        this.loadModelsFromSnapshot();
        if (initialSearchInput)
            this.filterModels(initialSearchInput);
        else
            this.updateList();
        this.tui.requestRender();
        void this.refreshModels();
    }
    loadModelsFromSnapshot() {
        const models = this.modelRuntime.getAvailableSnapshot().map((model) => ({
            provider: model.provider,
            id: model.id,
            model,
        }));
        this.allModels = this.sortModels(models);
        this.scopedModels = this.scopedModels.map((scoped) => {
            const refreshed = this.modelRuntime.getModel(scoped.model.provider, scoped.model.id);
            return refreshed ? { ...scoped, model: refreshed } : scoped;
        });
        this.scopedModelItems = this.scopedModels.map((scoped) => ({
            provider: scoped.model.provider,
            id: scoped.model.id,
            model: scoped.model,
        }));
        this.scopeModelItems = new Map();
        this.scopeNames = [];
        const byKey = new Map(this.allModels.map((item) => [`${item.provider}/${item.id}`, item]));
        for (const [name, ids] of MODEL_SCOPES) {
            const items = [...ids].map((key) => byKey.get(key)).filter(Boolean);
            this.scopeModelItems.set(name, items);
            if (items.length > 0)
                this.scopeNames.push(name);
        }
        if (MODEL_SCOPES.has(this.scope) && !this.scopeNames.includes(this.scope))
            this.scope = "all";
        if (this.scopeText) {
            this.scopeText.setText(this.getScopeText());
        }
        if (this.scopeHintText) {
            this.scopeHintText.setText(this.getScopeHintText());
        }
        this.activeModels = this.getScopeItems(this.scope);
        this.filteredModels = this.activeModels;
        const currentIndex = this.filteredModels.findIndex((item) => modelsAreEqual(this.currentModel, item.model));
        this.selectedIndex =
            currentIndex >= 0 ? currentIndex : Math.min(this.selectedIndex, Math.max(0, this.filteredModels.length - 1));
    }
    async refreshModels() {
        const timeoutMs = 15_000;
        let timedOut = false;
        this.refreshTimeout = setTimeout(() => {
            timedOut = true;
            this.refreshAbortController.abort();
        }, timeoutMs);
        try {
            const result = await refreshModelCatalogs(this.modelRuntime, this.refreshAbortController.signal);
            if (this.closed)
                return;
            this.refreshStatusMessage = "";
            if (result.aborted && timedOut) {
                this.errorMessage = "Model refresh timed out; showing cached models.";
            }
            else if (result.errors.size === 1) {
                this.errorMessage = `Could not refresh ${result.errors.keys().next().value}; showing cached models.`;
            }
            else if (result.errors.size > 1) {
                this.errorMessage = `Could not refresh ${result.errors.size} model catalogs (${[...result.errors.keys()].join(", ")}); showing cached models.`;
            }
            else {
                this.errorMessage = this.modelRuntime.getError();
                if (!this.errorMessage) {
                    this.refreshStatusMessage = "Model catalogs refreshed.";
                    this.refreshStatusSuccess = true;
                }
            }
            const selectedModel = this.filteredModels[this.selectedIndex]?.model;
            this.loadModelsFromSnapshot();
            // The user may have moved while the refresh was in flight, and the refresh can shift rows.
            this.filterModels(this.searchInput.getValue(), selectedModel);
            this.tui.requestRender();
        }
        catch (error) {
            if (this.closed)
                return;
            this.refreshStatusMessage = "";
            this.errorMessage = timedOut
                ? "Model refresh timed out; showing cached models."
                : `Could not refresh model catalogs: ${error instanceof Error ? error.message : String(error)}`;
            this.updateList();
            this.tui.requestRender();
        }
        finally {
            if (this.refreshTimeout)
                clearTimeout(this.refreshTimeout);
        }
    }
    dispose() {
        if (this.closed)
            return;
        this.closed = true;
        if (this.refreshTimeout)
            clearTimeout(this.refreshTimeout);
        this.refreshAbortController.abort();
    }
    sortModels(models) {
        const sorted = [...models];
        // Sort: current model first, default model second, then by provider.
        sorted.sort((a, b) => {
            const aIsCurrent = modelsAreEqual(this.currentModel, a.model);
            const bIsCurrent = modelsAreEqual(this.currentModel, b.model);
            if (aIsCurrent && !bIsCurrent)
                return -1;
            if (!aIsCurrent && bIsCurrent)
                return 1;
            const aIsDefault = this.isDefaultModel(a.model);
            const bIsDefault = this.isDefaultModel(b.model);
            if (aIsDefault && !bIsDefault)
                return -1;
            if (!aIsDefault && bIsDefault)
                return 1;
            return a.provider.localeCompare(b.provider);
        });
        return sorted;
    }
    getScopeText() {
        const label = (scope) => (this.scope === scope ? theme.fg("accent", scope) : theme.fg("muted", scope));
        const parts = ["all", "scoped", ...this.scopeNames];
        return `${theme.fg("muted", "Scope: ")}${parts.map(label).join(theme.fg("muted", " | "))}`;
    }
    getScopeHintText() {
        const parts = ["all", "scoped", ...this.scopeNames];
        return keyHint("tui.input.tab", "scope") + theme.fg("muted", ` (${parts.join("/")})`);
    }
    getScopeItems(scope) {
        if (scope === "scoped")
            return this.scopedModelItems;
        return this.scopeModelItems.get(scope) ?? this.allModels;
    }
    isDefaultModel(model) {
        return this.defaultModel?.provider === model.provider && this.defaultModel.id === model.id;
    }
    isDefaultSearch(query) {
        const normalized = query.trim().toLowerCase();
        return normalized.length > 0 && "default".startsWith(normalized);
    }
    setScope(scope) {
        if (this.scope === scope)
            return;
        this.scope = scope;
        this.activeModels = this.getScopeItems(scope);
        const currentIndex = this.activeModels.findIndex((item) => modelsAreEqual(this.currentModel, item.model));
        this.selectedIndex = currentIndex >= 0 ? currentIndex : 0;
        this.filterModels(this.searchInput.getValue());
        if (this.scopeText) {
            this.scopeText.setText(this.getScopeText());
        }
    }
    filterModels(query, preferredModel) {
        if (query) {
            const filtered = fuzzyFilter(this.activeModels, query, (item) => {
                const defaultText = this.isDefaultModel(item.model) ? " default" : "";
                return `${getModelSelectorSearchText(item.model)}${defaultText}`;
            }, (item) => getModelSearchPenalty(item.model));
            if (this.isDefaultSearch(query)) {
                const defaultItems = this.activeModels.filter((item) => this.isDefaultModel(item.model));
                const defaultKeys = new Set(defaultItems.map((item) => `${item.provider}\0${item.id}`));
                this.filteredModels = [
                    ...defaultItems,
                    ...filtered.filter((item) => !defaultKeys.has(`${item.provider}\0${item.id}`)),
                ];
            }
            else {
                this.filteredModels = filtered;
            }
        }
        else {
            this.filteredModels = this.activeModels;
        }
        // Keep the preferred model selected if it is still listed. Otherwise, when filtering
        // by a query, move the selector to the top row so the best match is highlighted.
        // When the query is cleared, keep the current position clamped to the (restored) list length.
        const preferredIndex = preferredModel
            ? this.filteredModels.findIndex((item) => modelsAreEqual(preferredModel, item.model))
            : -1;
        if (preferredIndex >= 0)
            this.selectedIndex = preferredIndex;
        else
            this.selectedIndex = query ? 0 : Math.min(this.selectedIndex, Math.max(0, this.filteredModels.length - 1));
        this.updateList();
    }
    updateList() {
        this.listContainer.clear();
        const startIndex = Math.max(0, Math.min(this.selectedIndex - Math.floor(MAX_VISIBLE / 2), this.filteredModels.length - MAX_VISIBLE));
        const endIndex = Math.min(startIndex + MAX_VISIBLE, this.filteredModels.length);
        // Show visible slice of filtered models
        for (let i = startIndex; i < endIndex; i++) {
            const item = this.filteredModels[i];
            if (!item)
                continue;
            const isSelected = i === this.selectedIndex;
            const isCurrent = modelsAreEqual(this.currentModel, item.model);
            const isDefault = this.isDefaultModel(item.model);
            const defaultBadge = isDefault ? theme.fg("muted", " · default") : "";
            const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
            const currentMarker = isCurrent ? theme.fg("accent", "✓ ") : "  ";
            // LOCAL PATCH (muzzpi): Fireworks models print their short name, not the
            // `accounts/fireworks/…` resource path; other providers keep pi's id (name).
            const fireworksLabel = item.provider === "fireworks"
                ? (item.model.name?.trim() || item.id.split("/").filter(Boolean).at(-1) || item.id)
                : undefined;
            const modelText = isSelected ? theme.fg("accent", fireworksLabel ?? item.id) : (fireworksLabel ?? item.id);
            const name = fireworksLabel ? undefined : getDistinctModelName({ id: item.id, name: item.model.name });
            const nameText = name ? theme.fg("muted", ` (${name})`) : "";
            const labelText = item.model.label ? theme.fg("muted", ` · ${item.model.label}`) : "";
            const providerBadge = theme.fg("muted", `[${item.provider}]`);
            const line = `${cursor}${currentMarker}${modelText}${nameText}${labelText} ${providerBadge}${defaultBadge}`;
            this.listContainer.addChild(new Text(line, 0, 0));
        }
        // Add scroll indicator if needed
        if (startIndex > 0 || endIndex < this.filteredModels.length) {
            const scrollInfo = theme.fg("muted", `  (${this.selectedIndex + 1}/${this.filteredModels.length})`);
            this.listContainer.addChild(new Text(scrollInfo, 0, 0));
        }
        // Show error message or "no results" if empty
        if (this.errorMessage) {
            // Show error in red
            const errorLines = this.errorMessage.split("\n");
            for (const line of errorLines) {
                this.listContainer.addChild(new Text(theme.fg("error", line), 0, 0));
            }
        }
        else if (this.filteredModels.length === 0) {
            this.listContainer.addChild(new Text(theme.fg("muted", "  No matching models"), 0, 0));
        }
        else {
            const selected = this.filteredModels[this.selectedIndex];
            this.listContainer.addChild(new Spacer(1));
            this.listContainer.addChild(new Text(theme.fg("muted", `  Model Name: ${selected.model.name}`), 0, 0));
        }
        if (this.refreshStatusMessage) {
            this.listContainer.addChild(new Spacer(1));
            this.listContainer.addChild(new Text(theme.fg(this.refreshStatusSuccess ? "success" : "muted", `  ${this.refreshStatusMessage}`), 0, 0));
        }
    }
    handleInput(keyData) {
        const kb = getKeybindings();
        const pageIndex = getSelectPageIndex(kb, keyData, this.selectedIndex, this.filteredModels.length, MAX_VISIBLE);
        if (kb.matches(keyData, "tui.input.tab")) {
            const scopes = ["all", ...(this.scopedModelItems.length > 0 ? ["scoped"] : []), ...this.scopeNames];
            if (scopes.length > 1) {
                this.setScope(scopes[(scopes.indexOf(this.scope) + 1) % scopes.length]);
                if (this.scopeHintText) {
                    this.scopeHintText.setText(this.getScopeHintText());
                }
            }
            return;
        }
        // Up arrow - wrap to bottom when at top
        if (kb.matches(keyData, "tui.select.up")) {
            if (this.filteredModels.length === 0)
                return;
            this.selectedIndex = this.selectedIndex === 0 ? this.filteredModels.length - 1 : this.selectedIndex - 1;
            this.updateList();
        }
        // Down arrow - wrap to top when at bottom
        else if (kb.matches(keyData, "tui.select.down")) {
            if (this.filteredModels.length === 0)
                return;
            this.selectedIndex = this.selectedIndex === this.filteredModels.length - 1 ? 0 : this.selectedIndex + 1;
            this.updateList();
        }
        // Page up/down
        else if (pageIndex !== undefined) {
            if (this.filteredModels.length === 0)
                return;
            this.selectedIndex = pageIndex;
            this.updateList();
        }
        // Enter
        else if (kb.matches(keyData, "tui.select.confirm")) {
            const selectedModel = this.filteredModels[this.selectedIndex];
            if (selectedModel) {
                this.handleSelect(selectedModel.model);
            }
        }
        // Escape or Ctrl+C
        else if (kb.matches(keyData, "tui.select.cancel")) {
            this.dispose();
            this.onCancelCallback();
        }
        // Select and save as default
        else if (kb.matches(keyData, "app.models.save") && this.onSelectAsDefaultCallback) {
            const selectedModel = this.filteredModels[this.selectedIndex];
            if (selectedModel) {
                this.dispose();
                this.onSelectAsDefaultCallback(selectedModel.model);
            }
        }
        // Pass everything else to search input. Cursor keys leave the query as it is and must not move the selection.
        else {
            const previousQuery = this.searchInput.getValue();
            this.searchInput.handleInput(keyData);
            const query = this.searchInput.getValue();
            if (query !== previousQuery)
                this.filterModels(query);
        }
    }
    handleSelect(model) {
        this.dispose();
        this.onSelectCallback(model);
    }
    getSearchInput() {
        return this.searchInput;
    }
}
//# sourceMappingURL=model-selector.js.map