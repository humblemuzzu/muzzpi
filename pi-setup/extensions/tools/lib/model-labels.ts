/**
 * What the editor and the Nexus footer print for a model: Fireworks ids are
 * resource paths (`accounts/fireworks/routers/…`), so they show the model's
 * short name from models.json (or its last path segment) instead.
 */
export function modelLabel(model: { provider?: string; id?: string; name?: string } | null | undefined): string | undefined {
	if (!model || typeof model.id !== "string") return undefined;
	if (model.provider === "fireworks") {
		const name = typeof model.name === "string" ? model.name.trim() : "";
		return name || model.id.split("/").filter(Boolean).at(-1) || model.id;
	}
	return model.id;
}
