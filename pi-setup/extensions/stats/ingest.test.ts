import { appendFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { zstdCompressSync } from "node:zlib";
import { expect, test } from "bun:test";
import { dropImports, ingestPiWarm, ingestWarm } from "./ingest";
import { type Ledger, readLedger, writeLedger } from "./ledger";
import { A, A_LEN, U, U_LEN } from "./record";
import { codexSpec } from "./sources/codex";
import { ingestFiles } from "./sources/files";
import { linkPiChildren, piSpec } from "./sources/pi";
import { bare, iso, PRICES, T0 } from "./test-helpers";

const header = (id: string) => `${JSON.stringify({ type: "session", id, timestamp: iso(T0), cwd: "/w" })}\n`;
const turn = (ms: number, cost: number) => `${JSON.stringify({ type: "message", timestamp: iso(ms), message: { role: "assistant", provider: "anthropic", model: "claude-opus-5", usage: { output: 1, cost: { total: cost } } } })}\n`;
const total = (l: Ledger) => l.records.reduce((a, r) => a + Object.values(r.usage).reduce((x, v) => x + v[U.cost], 0), 0);

test("appends are read from the last offset, deletions keep their record, a moved file is not counted twice", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "stats-ingest-"));
	const sessions = path.join(dir, "sessions");
	mkdirSync(path.join(sessions, "p"), { recursive: true });
	const a = path.join(sessions, "p", "a.jsonl");
	const b = path.join(sessions, "p", "b.jsonl");
	writeFileSync(a, header("A") + turn(T0, 1) + turn(T0 + 1, 2));
	writeFileSync(b, header("B") + turn(T0, 4));
	const spec = piSpec(sessions);
	const run = async (ledger?: Ledger) => {
		const out = await ingestFiles(spec, ledger, PRICES, () => {});
		return { records: out.records, stale: false, changed: out.changed };
	};

	const first = await run();
	expect(total(first)).toBe(7);
	expect((await run(first)).changed).toBe(false);

	appendFileSync(a, `${turn(T0 + 2, 8)}{"type":"message","timest`);
	const second = await run(first);
	expect(total(second)).toBe(15);
	expect(second.records.find((r) => r.key === "pi:A")!.offset).toBeLessThan(statSync(a).size);

	rmSync(b);
	const third = await run(second);
	expect(total(third)).toBe(15);

	renameSync(a, path.join(sessions, "p", "a-moved.jsonl"));
	const fourth = await run(third);
	expect(total(fourth)).toBe(15);
	expect(fourth.records.filter((r) => r.key === "pi:A").length).toBe(1);
});

test("an older ledger is re-read where its sources exist and keeps the sessions whose sources are gone", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "stats-ledger-"));
	const gone = bare("claude", "pruned");
	gone.usage["2026-01-01\tanthropic/claude-opus-5\tunknown"] = [1, 0, 0, 0, 0, 0, 7];
	gone.agents["2026-01-01\tExplore\tclaude-opus-5"] = [1, 2];
	writeFileSync(path.join(dir, "ledger-claude-v1.json"), JSON.stringify({ version: 1, timeZone: "UTC", records: [gone] }));
	const ledger = (await readLedger(dir, "claude"))!;
	expect(ledger.stale).toBe(true);
	const rec = ledger.records[0];
	expect([rec.usage["2026-01-01\tanthropic/claude-opus-5\tunknown"].length, rec.agents["2026-01-01\tExplore\tclaude-opus-5"].length]).toEqual([U_LEN, A_LEN]);
	expect(rec.usage["2026-01-01\tanthropic/claude-opus-5\tunknown"][U.cost]).toBe(7);
	await writeLedger(dir, "claude", ledger.records);
	expect(existsSync(path.join(dir, "ledger-claude-v1.json"))).toBe(false);
	expect((await readLedger(dir, "claude"))!.stale).toBe(false);
	expect(await ingestPiWarm(dir, dir, PRICES)).toBeUndefined();
});

test("a sub-agent with its own file in sessions-sub is counted there, once, under the session that ran it", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "stats-sub-"));
	const sessions = path.join(dir, "sessions");
	const sub = path.join(dir, "sessions-sub");
	mkdirSync(sessions, { recursive: true });
	mkdirSync(sub, { recursive: true });
	const reply = (ms: number, cost: number) => ({ role: "assistant", provider: "anthropic", model: "claude-opus-5", timestamp: ms, usage: { input: 10, output: 5, cost: { total: cost } } });
	const run = (id: string, cost: number) => ({ agent: "chad", continueId: id, model: "anthropic/claude-opus-5", status: "done", usage: { cost, turns: 1 }, messages: [reply(T0 + 1, cost)] });
	const result = (ms: number, details: unknown) => `${JSON.stringify({ type: "message", timestamp: iso(ms), message: { role: "toolResult", toolName: "chad", details } })}\n`;
	writeFileSync(path.join(sessions, "p.jsonl"), header("P") + result(T0 + 2, run("chad-own", 0.25)) + result(T0 + 3, run("chad-gone", 0.5)));
	writeFileSync(path.join(sub, "2026-10-10T09-00-00-000Z_chad-own.jsonl"), header("chad-own") + `${JSON.stringify({ type: "message", timestamp: iso(T0 + 1), message: reply(T0 + 1, 0.25) })}\n`);
	const out = await ingestFiles(piSpec(sessions), undefined, PRICES, () => {});
	linkPiChildren(out.records);
	const agents = (r: (typeof out.records)[number]) => Object.values(r.agents).reduce((a, v) => [a[0] + v[A.runs], a[1] + v[A.cost], a[2] + v[A.turns]], [0, 0, 0]);
	const child = out.records.find((r) => r.key === "pi:agent:chad-own")!;
	const parent = out.records.find((r) => r.key === "pi:P")!;
	expect([child.role, child.id, child.agentName]).toEqual(["agent", "P", "chad"]);
	expect(agents(child)).toEqual([0, 0.25, 1]);
	expect(agents(parent)).toEqual([2, 0.5, 1]);
	const again = await ingestFiles(piSpec(sessions), { records: out.records, stale: false }, PRICES, () => {});
	expect(again.changed).toBe(false);
});

test("a pi import is another harness's session: dropped whether or not that harness still has it", () => {
	const imported = bare("pi", "imp");
	imported.importOf = "opencode";
	const original = bare("opencode", "ses");
	expect(dropImports([imported, original]).map((r) => r.key)).toEqual(["opencode:ses"]);
	expect(dropImports([imported])).toEqual([]);
});

test("ingestWarm reads every fresh harness, skips stale/missing ones without cold reads, and reports missing harnesses", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "stats-warm-"));
	try {
		const cache = path.join(dir, "cache");
		const piSessions = path.join(dir, "pi");
		const codexDir = path.join(dir, "codex");
		const claudeDir = path.join(dir, "claude");
		const opencodeDir = path.join(dir, "opencode");
		const agyDir = path.join(dir, "agy");
		mkdirSync(path.join(piSessions, "p"), { recursive: true });
		mkdirSync(path.join(codexDir, "sessions"), { recursive: true });

		writeFileSync(path.join(piSessions, "p", "a.jsonl"), header("A") + turn(T0, 3));
		const thread = "01a070ea-b65d-7261-8f57-c2dfa2551ff1";
		const codexLines = [
			JSON.stringify({ timestamp: iso(T0), type: "session_meta", payload: { id: thread, cwd: "/w", model_provider: "openai" } }),
			JSON.stringify({ timestamp: iso(T0), type: "turn_context", payload: { model: "gpt-6", effort: "high" } }),
			JSON.stringify({ timestamp: iso(T0 + 1), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 100_000 }, last_token_usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 100_000 } } } }),
		].join("\n") + "\n";
		writeFileSync(path.join(codexDir, "sessions", `rollout-2026-10-10T09-00-00-${thread}.jsonl`), codexLines);

		const homes = { claude: claudeDir, codex: codexDir, opencode: opencodeDir, agy: [agyDir] };
		expect(await ingestWarm({ piSessions, cacheDir: cache, prices: PRICES, homes })).toBeUndefined();

		const piFirst = await ingestFiles(piSpec(piSessions), undefined, PRICES, () => {});
		await writeLedger(cache, "pi", piFirst.records);

		const partial = await ingestWarm({ piSessions, cacheDir: cache, prices: PRICES, homes });
		expect(partial?.included).toEqual(["pi"]);
		expect(partial?.missing).toEqual(["codex"]);
		expect(total({ records: partial!.records, stale: false })).toBe(3);

		const codexFirst = await ingestFiles(codexSpec(codexDir), undefined, PRICES, () => {});
		await writeLedger(cache, "codex", codexFirst.records);

		const full = await ingestWarm({ piSessions, cacheDir: cache, prices: PRICES, homes });
		expect(full?.included).toEqual(["pi", "codex"]);
		expect(full?.missing).toEqual([]);
		expect(total({ records: full!.records, stale: false })).toBeCloseTo(3.2, 12);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("codex .jsonl.zst round-trips, migrates from .jsonl without replay-wiping, and dedupes against uncompressed", async () => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "stats-zst-"));
	try {
		const sessions = path.join(dir, "sessions");
		mkdirSync(sessions, { recursive: true });
		const thread = "01a070ea-b65d-7261-8f57-c2dfa2551ff9";
		const plain = path.join(sessions, `rollout-2026-10-10T09-00-00-${thread}.jsonl`);
		const compressed = `${plain}.zst`;
		const lines = [
			JSON.stringify({ timestamp: iso(T0), type: "session_meta", payload: { id: thread, cwd: "/w", model_provider: "openai" } }),
			JSON.stringify({ timestamp: iso(T0), type: "turn_context", payload: { model: "gpt-6", effort: "high" } }),
			JSON.stringify({ timestamp: iso(T0 + 1), type: "event_msg", payload: { type: "token_count", info: { total_token_usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 100_000, reasoning_output_tokens: 0, total_tokens: 200_000 }, last_token_usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 100_000, reasoning_output_tokens: 0, total_tokens: 200_000 } } } }),
		].join("\n");
		const spec = codexSpec(dir);

		// First ingest from uncompressed .jsonl (100k in @ $2/M + 100k out @ $10/M = $1.20)
		writeFileSync(plain, `${lines}\n`);
		const fromPlain = await ingestFiles(spec, undefined, PRICES, () => {});
		expect(fromPlain.records.length).toBe(1);
		expect(fromPlain.records[0].source).toBe(plain);
		expect(total({ records: fromPlain.records, stale: false })).toBeCloseTo(1.2, 12);

		// When both exist, uncompressed wins (no double count)
		writeFileSync(compressed, zstdCompressSync(Buffer.from(lines)));
		const both = await ingestFiles(spec, { records: fromPlain.records, stale: false }, PRICES, () => {});
		expect(both.records.length).toBe(1);
		expect(total({ records: both.records, stale: false })).toBeCloseTo(1.2, 12);

		// Codex deletes .jsonl leaving only .jsonl.zst: must re-read cleanly without replay-wiping via its own old dedup
		rmSync(plain);
		const migrated = await ingestFiles(spec, { records: fromPlain.records, stale: false }, PRICES, () => {});
		expect(migrated.records.length).toBe(1);
		expect(migrated.records[0].source).toBe(plain);
		expect(total({ records: migrated.records, stale: false })).toBeCloseTo(1.2, 12);

		// Second read of unchanged .zst skips decompression
		const cached = await ingestFiles(spec, { records: migrated.records, stale: false }, PRICES, () => {});
		expect(cached.changed).toBe(false);
		expect(total({ records: cached.records, stale: false })).toBeCloseTo(1.2, 12);

		// A corrupted .zst keeps the prior ledger record instead of dropping it
		writeFileSync(compressed, Buffer.from("not-a-valid-zstd-stream"));
		const corrupted = await ingestFiles(spec, { records: migrated.records, stale: false }, PRICES, () => {});
		expect(corrupted.records.length).toBe(1);
		expect(total({ records: corrupted.records, stale: false })).toBeCloseTo(1.2, 12);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
