import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { dropImports, ingestPiWarm } from "./ingest";
import { type Ledger, readLedger, writeLedger } from "./ledger";
import { A, A_LEN, U, U_LEN } from "./record";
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
