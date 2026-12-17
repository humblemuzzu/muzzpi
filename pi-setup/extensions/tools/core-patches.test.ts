/**
 * The fast /resume patches must change nothing but speed: the list pi builds
 * matches stock's rules line for line, and a search narrowed from the previous
 * keystroke returns what a full scan returns. The list runs through the
 * installed pi, so this checks what pi runs.
 */
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { SessionManager } from "@mariozechner/pi-coding-agent";
const { filterAndSortSessions } = await import(
	path.join(import.meta.dir, "node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/components/session-selector-search.js"),
);

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "core-patches-"));
const AGENT_DIR = path.join(DIR, "agent");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
const SESSION_MANAGER = fs.realpathSync(path.join(import.meta.dir, "node_modules", "@mariozechner", "pi-coding-agent", "dist", "core", "session-manager.js"));
afterAll(() => {
	fs.rmSync(DIR, { recursive: true, force: true });
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
});

/** stock's buildSessionInfo (unchanged 1.4.0 to 1.5.0), over lines split on "\n" */
function stockInfo(file: string) {
	try {
		const stats = fs.statSync(file);
		let header: any = null, messageCount = 0, firstMessage = "", name: string | undefined, last: number | undefined;
		const all: string[] = [];
		for (const line of fs.readFileSync(file, "utf8").split("\n")) {
			if (!line.trim()) continue;
			let entry: any;
			try {
				entry = JSON.parse(line);
			} catch {
				continue;
			}
			if (!entry) continue;
			if (!header) {
				if (entry.type !== "session") return null;
				header = entry;
				continue;
			}
			if (entry.type === "session_info") name = entry.name?.trim() || undefined;
			if (entry.type !== "message") continue;
			messageCount++;
			const message = entry.message;
			const withContent = typeof message.role === "string" && "content" in message;
			if (withContent && (message.role === "user" || message.role === "assistant")) {
				const t = typeof message.timestamp === "number" ? message.timestamp : new Date(entry.timestamp).getTime();
				if (!Number.isNaN(t)) last = Math.max(last ?? 0, t);
			}
			if (!withContent || (message.role !== "user" && message.role !== "assistant")) continue;
			const text = typeof message.content === "string" ? message.content : message.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join(" ");
			if (!text) continue;
			all.push(text);
			if (!firstMessage && message.role === "user") firstMessage = text;
		}
		if (!header) return null;
		const headerTime = typeof header.timestamp === "string" ? new Date(header.timestamp).getTime() : NaN;
		return {
			path: file, id: header.id, cwd: typeof header.cwd === "string" ? header.cwd : "", name, parentSessionPath: header.parentSession,
			created: new Date(header.timestamp).getTime(),
			modified: (typeof last === "number" && last > 0 ? new Date(last) : !Number.isNaN(headerTime) ? new Date(headerTime) : stats.mtime).getTime(),
			messageCount, firstMessage: firstMessage || "(no messages)", allMessagesText: all.join(" "),
		};
	} catch {
		return null;
	}
}

const at = (n: number) => `2026-10-01T10:${String(n).padStart(2, "0")}:00.000Z`;
const msg = (id: string, parent: string | null, n: number, message: object) => JSON.stringify({ type: "message", id, parentId: parent, timestamp: at(n), message });
const toolResult = (id: string, parent: string, n: number, extra: object = {}) =>
	msg(id, parent, n, { role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text: "x".repeat(9000) }], isError: false, timestamp: 9_999_999_999_999, ...extra });

function write(name: string, lines: string[], trailingNewline = true): string {
	const file = path.join(DIR, `${name}.jsonl`);
	fs.writeFileSync(file, lines.join("\n") + (trailingNewline ? "\n" : ""));
	return file;
}

describe("fast /resume", () => {
	const header = (id: string) => JSON.stringify({ type: "session", version: 3, id, timestamp: at(0), cwd: "/work" });
	const user = (id: string, parent: string | null, n: number, text: string) => msg(id, parent, n, { role: "user", content: [{ type: "text", text }], timestamp: Date.parse(at(n)) });
	write("plain", [header("plain"), user("u1", null, 1, "hello"), toolResult("t1", "u1", 2), JSON.stringify({ type: "session_info", id: "n", parentId: "t1", timestamp: at(3), name: " named " })]);
	write("torn-tail", [header("torn"), user("u1", null, 1, "a"), `${toolResult("t1", "u1", 2).slice(0, 300)}{"a":{}}`], false);
	write("glued", [header("glued"), user("u1", null, 1, "a"), `${toolResult("t1", "u1", 2).slice(0, 300)}${toolResult("t2", "u1", 3)}`, user("u2", "t2", 4, "after")]);
	write("string-content", [header("sc"), msg("u1", null, 1, { role: "user", content: "plain string" }), toolResult("t1", "u1", 2, { content: "string out" })]);
	write("no-message-field", [header("broken"), user("u1", null, 1, "a"), JSON.stringify({ type: "message", id: "x", parentId: "u1", timestamp: at(2) })]);
	write("not-a-session", [user("u1", null, 1, "a")]);
	write("unicode", [header("uni"), user("u1", null, 1, "line\u2028sep नमस्ते"), toolResult("t1", "u1", 2)]);

	test("every session reads exactly as stock reads it", async () => {
		const infos = await SessionManager.listAll(DIR);
		const got = new Map(infos.map((s: any) => [s.path, { ...s, created: s.created.getTime(), modified: s.modified.getTime() }]));
		for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(DIR, f))) {
			expect([path.basename(file), got.get(file) ?? null]).toEqual([path.basename(file), stockInfo(file)]);
		}
	});

	test("a search narrowed from the previous keystroke equals a full scan", () => {
		let seed = 7;
		const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
		const pick = (chars: string, n: number) => Array.from({ length: n }, () => chars[Math.floor(rand() * chars.length)]).join("");
		const textChars = "abcdeiklmnopstuvz0123456789 -_./:ÄéİKΣ";
		const sessions = Array.from({ length: 400 }, (_, i) => ({
			path: `/s/${i}.jsonl`, id: pick("0123456789abcdef-", 12), name: rand() < 0.4 ? pick(textChars, 4 + Math.floor(rand() * 12)) : undefined,
			cwd: `/w/${pick(textChars, 6)}`, allMessagesText: pick(textChars, 20 + Math.floor(rand() * 200)),
			modified: new Date(1_700_000_000_000 + Math.floor(rand() * 1e9)),
		}));
		const queryChars = 'abcdeiklmnopstuvz0123456789 -_./:"ÄéİKΣ\t';
		const queries = ["a1", "a12b", "ab12", "12ab", "re:ab", '"ab c" d', "ΣΣa"];
		for (let i = 0; i < 600; i++) queries.push(pick(queryChars, 1 + Math.floor(rand() * 7)));
		for (const mode of ["relevance", "recent"]) {
			for (const query of queries) {
				const steps = Array.from({ length: query.length }, (_, k) => query.slice(0, k + 1));
				steps.push(query.slice(0, -1), query);
				const paths = (list: { path: string }[]) => list.map((s) => s.path);
				const narrowed = steps.map((typed) => paths(filterAndSortSessions(sessions, typed, mode)));
				const full = steps.map((typed) => paths(filterAndSortSessions([...sessions], typed, mode)));
				steps.forEach((typed, k) => expect([mode, typed, narrowed[k]]).toEqual([mode, typed, full[k]]));
			}
		}
	});
});

describe("the session list disk cache", () => {
	/** listAll(DIR) in a fresh process, against an agent dir of its own */
	function childList(agentDir: string): any[] {
		const script = path.join(DIR, "child-list.mjs");
		fs.writeFileSync(script, `import { SessionManager } from ${JSON.stringify(pathToFileURL(SESSION_MANAGER).href)};\nconst infos = await SessionManager.listAll(${JSON.stringify(DIR)});\nprocess.stdout.write(JSON.stringify(infos.map((s) => ({ ...s, created: s.created.getTime(), modified: s.modified.getTime() }))));\n`);
		const run = Bun.spawnSync([process.execPath, script], {
			env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
			stdout: "pipe",
			stderr: "pipe",
		});
		if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
		return JSON.parse(new TextDecoder().decode(run.stdout));
	}

	test("a fresh process reads the saved rows and gets exactly what the full scan got", () => {
		const agent = fs.mkdtempSync(path.join(os.tmpdir(), "session-info-agent-"));
		try {
			const cold = childList(agent);
			const cacheDir = path.join(agent, "cache", "session-info");
			const cacheFiles = fs.readdirSync(cacheDir);
			expect(cacheFiles.length).toBe(1);
			const wroteAt = fs.statSync(path.join(cacheDir, cacheFiles[0]!)).mtimeMs;
			const warm = childList(agent);
			expect(warm).toEqual(cold);
			expect(fs.statSync(path.join(cacheDir, cacheFiles[0]!)).mtimeMs).toBe(wroteAt);
			const got = new Map(warm.map((s) => [s.path, s]));
			for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(DIR, f))) {
				expect([path.basename(file), got.get(file) ?? null]).toEqual([path.basename(file), stockInfo(file)]);
			}
		} finally {
			fs.rmSync(agent, { recursive: true, force: true });
		}
	});

	test("a removed session directory's cache file is pruned", () => {
		const agent = fs.mkdtempSync(path.join(os.tmpdir(), "session-info-agent-"));
		try {
			const sessionsDir = path.join(agent, "sessions");
			const dirA = path.join(sessionsDir, "--work-a--");
			fs.mkdirSync(dirA, { recursive: true });
			const header = (id: string, cwd: string) => JSON.stringify({ type: "session", version: 3, id, timestamp: at(0), cwd });
			const write = (dir: string, id: string, cwd: string) => fs.writeFileSync(path.join(dir, `${id}.jsonl`), [header(id, cwd), msg(`u-${id}`, null, 1, { role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.parse(at(1)) })].join("\n") + "\n");
			write(dirA, "a", "/work/a");
			const script = path.join(DIR, "child-listall.mjs");
			fs.writeFileSync(script, `import { SessionManager } from ${JSON.stringify(pathToFileURL(SESSION_MANAGER).href)};\nprocess.stdout.write(JSON.stringify((await SessionManager.listAll()).map((s) => s.id)));`);
			const list = () => {
				const run = Bun.spawnSync([process.execPath, script], { env: { ...process.env, PI_CODING_AGENT_DIR: agent }, stdout: "pipe", stderr: "pipe" });
				if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
				return JSON.parse(new TextDecoder().decode(run.stdout));
			};
			const cacheDir = path.join(agent, "cache", "session-info");
			expect(list()).toEqual(["a"]);
			expect(fs.readdirSync(cacheDir).length).toBe(1);
			fs.rmSync(dirA, { recursive: true, force: true });
			const dirB = path.join(sessionsDir, "--work-b--");
			fs.mkdirSync(dirB, { recursive: true });
			write(dirB, "b", "/work/b");
			expect(list()).toEqual(["b"]);
			expect(fs.readdirSync(cacheDir)).toEqual([createHash("sha1").update(dirB).digest("hex").slice(0, 16) + ".json"]);
		} finally {
			fs.rmSync(agent, { recursive: true, force: true });
		}
	});

	test("a grown or rewritten session is rescanned, and a deleted one leaves the cache", async () => {
		const agent = fs.mkdtempSync(path.join(os.tmpdir(), "session-info-agent-"));
		try {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-info-dir-"));
			try {
				const file = path.join(dir, "a.jsonl");
				const header = JSON.stringify({ type: "session", version: 3, id: "a", timestamp: at(0), cwd: "/work" });
				const user = (n: number, text: string) => msg(`u${n}`, null, n, { role: "user", content: [{ type: "text", text }], timestamp: Date.parse(at(n)) });
				fs.writeFileSync(file, [header, user(1, "first")].join("\n") + "\n");
				const script = path.join(DIR, "child-grow.mjs");
				fs.writeFileSync(script, `import { SessionManager } from ${JSON.stringify(pathToFileURL(SESSION_MANAGER).href)};\nconst infos = await SessionManager.list("/work", ${JSON.stringify(dir)});\nprocess.stdout.write(JSON.stringify(infos.map((s) => ({ id: s.id, messageCount: s.messageCount, text: s.allMessagesText }))));\n`);
				const list = () => {
					const run = Bun.spawnSync([process.execPath, script], { env: { ...process.env, PI_CODING_AGENT_DIR: agent }, stdout: "pipe", stderr: "pipe" });
					if (run.exitCode !== 0) throw new Error(new TextDecoder().decode(run.stderr));
					return JSON.parse(new TextDecoder().decode(run.stdout));
				};
				expect(list()).toEqual([{ id: "a", messageCount: 1, text: "first" }]);
				fs.appendFileSync(file, user(2, "second") + "\n");
				expect(list()).toEqual([{ id: "a", messageCount: 2, text: "first second" }]);
				fs.rmSync(file);
				expect(list()).toEqual([]);
				expect(fs.readdirSync(path.join(agent, "cache", "session-info")).length).toBe(1);
			} finally {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		} finally {
			fs.rmSync(agent, { recursive: true, force: true });
		}
	});
});
