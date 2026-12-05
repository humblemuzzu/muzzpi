import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";
import { dayKey, U } from "../record";
import { PRICES, T0 } from "../test-helpers";
import { ingestAgy } from "./antigravity";

const DAY = dayKey(T0);
const step = (index: number, ms: number, input: number, cacheRead: number, output: number, type = "PLANNER_RESPONSE") =>
	`${JSON.stringify({ step_index: index, type, created_at: new Date(ms).toISOString(), model: "gemini-4-neon", input_tokens: input, cache_read_tokens: cacheRead, output_tokens: output })}\n`;

test("a conversation's transcript: each call once, a checkpoint as spend and a compaction; unchanged files are not re-read", async () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "agy-"));
	const logs = path.join(root, "brain", "conv-1", ".system_generated", "logs");
	mkdirSync(logs, { recursive: true });
	const transcript = path.join(logs, "transcript.jsonl");
	writeFileSync(transcript, step(1, T0, 1000, 0, 100) + step(2, T0 + 1000, 200, 1000, 50) + step(2, T0 + 60_000, 300, 1200, 60) + step(3, T0 + 70_000, 5000, 0, 400, "CHECKPOINT"));

	const first = await ingestAgy(undefined, PRICES, () => {}, undefined, [root]);
	const [rec] = first.records;
	const u = rec.usage[`${DAY}\tgoogle/gemini-4-neon\tunknown`];
	expect([rec.key, rec.id, rec.role, u[U.turns], u[U.input], u[U.output]]).toEqual(["agy:conv-1", "conv-1", "session", 3, 6500, 610]);
	expect(rec.compactions.length).toBe(1);

	const again = await ingestAgy({ records: first.records, stale: false, extra: first.extra }, PRICES, () => {}, undefined, [root]);
	expect(again.changed).toBe(false);
	expect(again.records[0]).toBe(rec);

	appendFileSync(transcript, step(4, T0 + 80_000, 10, 6000, 5));
	const grown = await ingestAgy({ records: first.records, stale: false, extra: first.extra }, PRICES, () => {}, undefined, [root]);
	expect(grown.changed).toBe(true);
	expect(grown.records[0].usage[`${DAY}\tgoogle/gemini-4-neon\tunknown`][U.turns]).toBe(4);
});
