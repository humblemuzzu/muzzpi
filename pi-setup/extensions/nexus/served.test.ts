import { describe, expect, test } from "bun:test";
import { formatStatus, isSameModel, selectionLabel, servedModel, servedStatus, shortModelId, statusLabel } from "./served";

const auto = { provider: "fireworks", id: "auto" };
const answer = (fields: Record<string, unknown> = {}) => ({
	role: "assistant",
	provider: "fireworks",
	model: "auto",
	stopReason: "stop",
	...fields,
});

describe("Nexus served-model status", () => {
	test("shortModelId takes the last path segment and strips control and format characters", () => {
		expect(shortModelId("accounts/fireworks/routers/auto")).toBe("auto");
		expect(shortModelId("glm\u0007-5p3\u202e")).toBe("glm-5p3");
		expect(shortModelId(undefined)).toBe("");
	});

	test("Nexus Auto names the served model of its newest answer", () => {
		expect(servedStatus(auto, [answer({ responseModel: "glm-5p3" })])).toBe("Nexus Auto → glm-5p3");
		expect(servedModel(auto, [answer({ responseModel: "claude-opus-5-5" })])).toEqual({
			chosen: "auto",
			label: "Nexus Auto",
			served: "claude-opus-5-5",
		});
	});

	test("a served model behind a path is shortened", () => {
		expect(servedStatus(auto, [answer({ responseModel: "accounts/fireworks/models/glm-5p3" })])).toBe("Nexus Auto → glm-5p3");
	});

	test("nothing is shown when the served model is the selected one", () => {
		const glm = { provider: "fireworks", id: "accounts/fireworks/routers/glm-latest" };
		expect(servedStatus(glm, [answer({ model: glm.id, responseModel: "glm-latest" })])).toBeUndefined();
		expect(servedStatus(glm, [answer({ model: glm.id, responseModel: "glm-5p3" })])).toBe("glm-latest → glm-5p3");
	});

	test("a Fast or Ultra-fast router of the selected model counts as the same model", () => {
		expect(isSameModel("glm-latest-fast", "glm-latest")).toBe(true);
		expect(isSameModel("kimi-fast-latest", "kimi")).toBe(false);
		expect(servedStatus({ provider: "fireworks", id: "glm-ultrafast" }, [answer({ model: "glm-ultrafast", responseModel: "glm" })])).toBeUndefined();
	});
	test("a failed or aborted answer without a served model keeps the last good one", () => {
		const status = servedStatus(auto, [
			answer({ responseModel: "deepseek-v4p1-flash" }),
			answer({ stopReason: "error", responseModel: undefined }),
			answer({ stopReason: "aborted" }),
		]);
		expect(status).toBe("Nexus Auto → deepseek-v4p1-flash");
	});

	test("another provider or a newer answer from a different selection shows nothing", () => {
		expect(servedStatus({ provider: "deepseek", id: "deepseek-flash" }, [answer({ provider: "deepseek", id: "x" })])).toBeUndefined();
		expect(servedStatus(auto, [answer({ responseModel: "glm-5p3" }), answer({ model: "other", responseModel: "glm-5p3" })])).toBeUndefined();
		expect(selectionLabel("auto")).toBe("Nexus Auto");
		expect(selectionLabel("glm-latest")).toBe("glm-latest");
	});

	test("a pinned Fireworks model names itself, and the line carries tokens per second", () => {
		const pinned = { provider: "fireworks", id: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast" };
		expect(statusLabel(pinned, [])).toBe("deepseek-v4p1-flash-1214-ultrafast");
		expect(formatStatus(pinned, [], 1500)).toBe("deepseek-v4p1-flash-1214-ultrafast · 1,500 t/s");
		expect(formatStatus(auto, [answer({ responseModel: "deepseek-v4p1-flash" })], 1499.6)).toBe("Nexus Auto → deepseek-v4p1-flash · 1,500 t/s");
		expect(formatStatus(auto, [])).toBe("Nexus Auto");
		expect(formatStatus({ provider: "deepseek", id: "x" }, [], 1500)).toBeUndefined();
	});

	test("the model's short name replaces the Fireworks resource path", () => {
		const pinned = {
			provider: "fireworks",
			id: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
			name: "deepseek-flash-UF✨",
		};
		expect(statusLabel(pinned, [])).toBe("deepseek-flash-UF✨");
		expect(formatStatus(pinned, [], 1500)).toBe("deepseek-flash-UF✨ · 1,500 t/s");
		const alias = { provider: "fireworks", id: "accounts/fireworks/routers/glm-latest", name: "glm" };
		expect(servedStatus(alias, [answer({ model: alias.id, responseModel: "glm-5p3" })])).toBe("glm → glm-5p3");
	});
});
