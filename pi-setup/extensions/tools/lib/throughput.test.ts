import { describe, expect, test } from "bun:test";
import { aggregateTps, formatTps, throughputSample } from "./throughput";

const message = (fields: Record<string, unknown> = {}) => ({
	role: "assistant",
	stopReason: "stop",
	usage: { output: 500 },
	durationMs: 2_000,
	...fields,
});

describe("throughput", () => {
	test("a settled assistant message yields output over pi's monotonic request duration", () => {
		expect(throughputSample(message())).toEqual({ outputTokens: 500, durationMs: 2_000 });
	});

	test("reasoning stays in the numerator: usage.output already includes it", () => {
		const sample = throughputSample(message({ usage: { output: 1_000, reasoning: 600 } }));
		expect(sample?.outputTokens).toBe(1_000);
	});

	test("tool-use and length responses count; errors, aborts, empty or untimed ones do not", () => {
		expect(throughputSample(message({ stopReason: "toolUse" }))).toBeDefined();
		expect(throughputSample(message({ stopReason: "length" }))).toBeDefined();
		expect(throughputSample(message({ stopReason: "error" }))).toBeUndefined();
		expect(throughputSample(message({ stopReason: "aborted" }))).toBeUndefined();
		expect(throughputSample(message({ usage: { output: 0 } }))).toBeUndefined();
		expect(throughputSample(message({ usage: undefined }))).toBeUndefined();
		expect(throughputSample(message({ durationMs: undefined }))).toBeUndefined();
		expect(throughputSample(message({ durationMs: 99 }))).toBeUndefined();
	});

	test("anything that is not an assistant message is ignored", () => {
		expect(throughputSample(message({ role: "user" }))).toBeUndefined();
		expect(throughputSample(undefined)).toBeUndefined();
	});

	test("the run figure is token-weighted over provider time, not a mean of per-response rates", () => {
		const short = { outputTokens: 100, durationMs: 1_000 };
		const long = { outputTokens: 1_000, durationMs: 5_000 };
		expect(aggregateTps([short, long])).toBeCloseTo(1_100 / 6, 12);
		expect(aggregateTps([])).toBeUndefined();
	});

	test("formatting rounds, groups thousands and hides missing figures", () => {
		expect(formatTps(1_499.6)).toBe("1,500 t/s");
		expect(formatTps(62.2)).toBe("62 t/s");
		expect(formatTps(0)).toBe("");
		expect(formatTps(Number.NaN)).toBe("");
		expect(formatTps(undefined)).toBe("");
	});
});
