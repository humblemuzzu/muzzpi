import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { UsageCall } from "../call";
import { n, type SqlQuery, s, sqlList } from "../sqlite";
import { type OpencodeCounters, type OpencodeRow, opencodeCall, opencodeKey, opencodeResidual } from "./opencode";

/**
 * OpenCode's data, read by session tree: a sub-agent's session belongs to its root session, and a tree is re-read
 * whole whenever any session in it changed, so rewritten, reverted and forked rows all land as they now are.
 *
 * A database may hold 2.x tables (`session_v2`, `session_message`), 1.x tables (`session`, `message`) or, mid-migration,
 * both under the same row ids; older installs left JSON files (see `legacyRoots`). Rows are united by id (2.x
 * wins), and the copies one call leaves in several stores share its key.
 */

/** One session of a tree: the root, or a sub-agent's child session (`agent` set), each one sub-agent run. */
export interface OpencodeSession {
	readonly id: string;
	readonly parent: string;
	readonly dir: string;
	readonly title: string;
	readonly created: number;
	readonly agent: string | undefined;
	readonly calls: UsageCall[];
}

export interface OpencodeTree {
	readonly rootId: string;
	readonly dir: string;
	readonly created: number;
	readonly sessions: OpencodeSession[];
}

export interface OpencodeRead {
	readonly trees: OpencodeTree[];
	/** Where the next read starts: the newest `time_updated` read, but never within `SETTLE_MS` of the read. */
	readonly watermark: number;
	/** Models seen reporting reasoning beside output, carried to the next read. */
	readonly apart: string[];
}

interface Session {
	readonly id: string;
	readonly parent: string;
	readonly dir: string;
	readonly title: string;
	readonly agent: string;
	readonly created: number;
	readonly updated: number;
	readonly counters: OpencodeCounters | undefined;
}

type Row = OpencodeRow & { readonly rowId: string; readonly agent: string };

interface Store {
	readonly sessions: "session_v2" | "session";
	readonly messages: "session_message" | "message";
	readonly columns: ReadonlySet<string>;
}

const CHUNK = 400;
/** A write stamped this long before a read may still be in flight while it runs, so the next read covers it again. */
const SETTLE_MS = 2000;
const COUNTERS = ["tokens_input", "tokens_output", "tokens_reasoning", "tokens_cache_read", "tokens_cache_write"];

export function opencodeDatabases(home: string): string[] {
	if (!existsSync(home)) return [];
	return readdirSync(home)
		.filter((name) => /^opencode(-[A-Za-z0-9._-]+)?\.db$/.test(name))
		.sort()
		.map((name) => join(home, name));
}

/** The 1.x store first, so the 2.x one overrides it wherever both hold a session or a row. */
async function storesOf(query: SqlQuery): Promise<Store[]> {
	const tables = new Set((await query("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => s(r.name)));
	const pairs: Array<[Store["sessions"], Store["messages"]]> = [
		["session", "message"],
		["session_v2", "session_message"],
	];
	const out: Store[] = [];
	for (const [sessions, messages] of pairs) {
		if (!tables.has(sessions) || !tables.has(messages)) continue;
		const columns = new Set((await query(`SELECT name FROM pragma_table_info('${sessions}')`)).map((r) => s(r.name)));
		out.push({ sessions, messages, columns });
	}
	return out;
}

async function readSessions(query: SqlQuery, st: Store, into: Map<string, Session>): Promise<void> {
	const counters = COUNTERS.every((c) => st.columns.has(c));
	const column = (name: string) => (st.columns.has(name) ? `COALESCE(${name}, '')` : "''");
	const rows = await query(
		`SELECT id, COALESCE(parent_id, '') AS parent, COALESCE(directory, '') AS dir, ${column("title")} AS title,
			${column("agent")} AS agent, time_created AS created,
			time_updated AS updated${counters ? `, ${COUNTERS.join(", ")}` : ""} FROM ${st.sessions}`,
	);
	for (const r of rows) {
		const id = s(r.id);
		into.set(id, {
			id,
			parent: s(r.parent),
			dir: s(r.dir),
			title: s(r.title),
			agent: s(r.agent),
			created: n(r.created),
			updated: n(r.updated),
			counters: counters
				? {
						input: n(r.tokens_input),
						output: n(r.tokens_output),
						reasoning: n(r.tokens_reasoning),
						cacheRead: n(r.tokens_cache_read),
						cacheWrite: n(r.tokens_cache_write),
					}
				: undefined,
		});
	}
}

function rowSql(st: Store): string {
	const v2 = st.messages === "session_message";
	const f = (path: string) => `json_extract(data, '${path}')`;
	return `SELECT id AS rowId, session_id AS sessionId, COALESCE(${f("$.time.created")}, time_created) AS created,
		COALESCE(${f(v2 ? "$.model.providerID" : "$.providerID")}, '') AS provider, COALESCE(${f(v2 ? "$.model.id" : "$.modelID")}, '') AS model,
		COALESCE(${f(v2 ? "$.model.variant" : "$.variant")}, '') AS variant,
		COALESCE(${f("$.tokens.input")}, 0) AS input, COALESCE(${f("$.tokens.output")}, 0) AS output,
		COALESCE(${f("$.tokens.reasoning")}, 0) AS reasoning, COALESCE(${f("$.tokens.cache.read")}, 0) AS cacheRead,
		COALESCE(${f("$.tokens.cache.write")}, 0) AS cacheWrite, COALESCE(${f("$.cost")}, 0) AS cost,
		COALESCE(${f("$.error.name")}, '') AS errorName, COALESCE(${f("$.agent")}, ${f("$.mode")}, '') AS agent
		FROM ${st.messages} WHERE ${v2 ? "type = 'assistant'" : `${f("$.role")} = 'assistant'`}`;
}

function toRow(r: Record<string, unknown>): Row {
	return {
		rowId: s(r.rowId),
		sessionId: s(r.sessionId),
		created: n(r.created),
		provider: s(r.provider),
		model: s(r.model),
		variant: s(r.variant),
		input: n(r.input),
		output: n(r.output),
		reasoning: n(r.reasoning),
		cacheRead: n(r.cacheRead),
		cacheWrite: n(r.cacheWrite),
		cost: n(r.cost),
		errorName: s(r.errorName),
		agent: s(r.agent),
	};
}

function rootOf(id: string, sessions: ReadonlyMap<string, Session>): string {
	let cur = id;
	for (let i = 0; i < 32; i++) {
		const parent = sessions.get(cur)?.parent;
		if (!parent || !sessions.has(parent)) break;
		cur = parent;
	}
	return cur;
}

async function inChunks<T>(ids: readonly string[], read: (chunk: readonly string[]) => Promise<T[]>): Promise<T[]> {
	const out: T[] = [];
	for (let i = 0; i < ids.length; i += CHUNK) out.push(...(await read(ids.slice(i, i + CHUNK))));
	return out;
}

function groupBy<T>(items: Iterable<T>, key: (t: T) => string): Map<string, T[]> {
	const out = new Map<string, T[]>();
	for (const item of items) {
		const k = key(item);
		const list = out.get(k);
		if (list) list.push(item);
		else out.set(k, [item]);
	}
	return out;
}

/** The session's residual, dated at its first compaction (whose summary call has no row) or else its first call. */
function residualOf(
	session: Session,
	rows: readonly Row[],
	compactions: readonly number[],
	apart: ReadonlySet<string>,
	agent: string | undefined,
): UsageCall | undefined {
	if (!session.counters || rows.length === 0) return undefined;
	const sorted = [...rows].sort((a, b) => a.created - b.created);
	const first = compactions.length ? Math.min(...compactions) : undefined;
	const anchor = first === undefined ? sorted[0] : ([...sorted].reverse().find((r) => r.created <= first) ?? sorted[0]);
	if (!anchor) return undefined;
	return opencodeResidual(
		session.id,
		session.counters,
		rows,
		anchor.provider,
		anchor.model,
		first ?? anchor.created,
		apart,
		agent,
	);
}

/** Assembles the trees of `members` from their sessions, rows and compaction instants. */
function treesOf(
	members: readonly string[],
	sessions: ReadonlyMap<string, Session>,
	rows: readonly Row[],
	compactions: ReadonlyMap<string, number[]>,
	apart: ReadonlySet<string>,
): OpencodeTree[] {
	const rowsBy = groupBy(rows, (r) => r.sessionId);
	const trees = new Map<string, OpencodeTree>();
	for (const id of members) {
		const session = sessions.get(id);
		if (!session) continue;
		const rootId = rootOf(id, sessions);
		const root = sessions.get(rootId) ?? session;
		let tree = trees.get(rootId);
		if (!tree) {
			tree = { rootId, dir: root.dir || session.dir, created: root.created, sessions: [] };
			trees.set(rootId, tree);
		}
		const own = rowsBy.get(id) ?? [];
		const agent = session.parent ? session.agent || own.find((r) => r.agent)?.agent || "subagent" : undefined;
		const calls: UsageCall[] = [];
		for (const row of own) {
			const call = opencodeCall(row, apart, agent);
			if (call) calls.push(call);
		}
		const residual = residualOf(session, own, compactions.get(id) ?? [], apart, agent);
		if (residual) calls.push(residual);
		const { parent, dir, title, created } = session;
		tree.sessions.push({ id, parent, dir, title, created, agent, calls });
	}
	return [...trees.values()];
}

/**
 * The session trees changed after `since` (every tree when it is 0), each with every call and run it now holds.
 * `known` are models already seen reporting reasoning beside output; `now` is the time of the read.
 */
export async function readOpencodeDb(
	query: SqlQuery,
	since: number,
	known: readonly string[],
	now: number,
): Promise<OpencodeRead | undefined> {
	const stores = await storesOf(query);
	if (stores.length === 0) return undefined;
	const sessions = new Map<string, Session>();
	for (const st of stores) await readSessions(query, st, sessions);
	const changed = new Set<string>();
	let newest = since;
	for (const session of sessions.values()) {
		if (since <= 0 || session.updated > since) changed.add(session.id);
		newest = Math.max(newest, session.updated);
	}
	for (const st of stores) {
		const sql = `SELECT DISTINCT session_id AS id FROM ${st.messages} WHERE time_updated > ${Math.trunc(since)}`;
		if (since > 0) for (const r of await query(sql)) changed.add(s(r.id));
		const [latest] = await query(`SELECT MAX(time_updated) AS m FROM ${st.messages}`);
		newest = Math.max(newest, n(latest?.m));
	}
	const watermark = Math.max(since, Math.min(newest, now - SETTLE_MS));
	const roots = new Set([...changed].map((id) => rootOf(id, sessions)));
	const members = [...sessions.values()].filter((x) => roots.has(rootOf(x.id, sessions))).map((x) => x.id);
	const byRow = new Map<string, Row>();
	for (const st of stores) {
		const select = rowSql(st);
		for (const row of await inChunks(members, async (chunk) =>
			(await query(`${select} AND session_id IN (${sqlList(chunk)})`)).map(toRow),
		)) {
			byRow.set(row.rowId, row);
		}
	}
	const compactions = new Map<string, number[]>();
	if (stores.some((st) => st.messages === "session_message")) {
		const sql =
			"SELECT session_id AS sessionId, time_created AS ms FROM session_message WHERE type = 'compaction' AND session_id IN";
		for (const r of await inChunks(members, async (chunk) => [...(await query(`${sql} (${sqlList(chunk)})`))])) {
			const list = compactions.get(s(r.sessionId)) ?? [];
			list.push(n(r.ms));
			compactions.set(s(r.sessionId), list);
		}
	}
	const rows = [...byRow.values()];
	const apart = new Set(known);
	for (const r of rows) if (r.reasoning > r.output) apart.add(`${r.provider}/${r.model}`);
	return { trees: treesOf(members, sessions, rows, compactions, apart), watermark, apart: [...apart] };
}

/**
 * Where OpenCode kept messages as JSON before SQLite: 1.x's `storage/message/<session>/`, and 0.x's
 * `project/<slug>/storage/session/message/<session>/`, whose assistant fields sit under `metadata.assistant`.
 */
function legacyRoots(home: string): string[] {
	const roots = [join(home, "storage", "message")];
	const projects = join(home, "project");
	for (const slug of existsSync(projects) ? readdirSync(projects).sort() : []) {
		roots.push(join(projects, slug, "storage", "session", "message"));
	}
	return roots.filter((root) => existsSync(root));
}

/** A stamp of the legacy JSON trees, which OpenCode stopped writing when it moved to SQLite. */
export function opencodeLegacyStamp(home: string): string {
	const roots = legacyRoots(home);
	if (roots.length === 0) return "none";
	return roots.map((root) => `${statSync(root).mtimeMs}:${readdirSync(root).length}`).join("|");
}

/** The sessions whose assistant rows carry one of `keys` (`opencodeKey`s): where a fork's copies of a call live. */
export async function opencodeKeyHolders(query: SqlQuery, keys: readonly string[]): Promise<Set<string>> {
	const wanted = new Set(keys);
	const created = [...new Set(keys.map((k) => Number(k.split("|")[0])))].filter(Number.isFinite);
	const out = new Set<string>();
	if (created.length === 0) return out;
	const at = `COALESCE(json_extract(data, '$.time.created'), time_created) IN (${created.join(",")})`;
	for (const st of await storesOf(query)) {
		for (const row of (await query(`${rowSql(st)} AND ${at}`)).map(toRow))
			if (wanted.has(opencodeKey(row))) out.add(row.sessionId);
	}
	return out;
}

/** Every message id the database holds: a legacy file of the same message is a copy. */
export async function opencodeMessageIds(query: SqlQuery): Promise<Set<string>> {
	const ids = new Set<string>();
	for (const st of await storesOf(query))
		for (const r of await query(`SELECT id FROM ${st.messages}`)) ids.add(s(r.id));
	return ids;
}

function legacyRow(rowId: string, sessionId: string, d: Record<string, any>): { row: Row; dir: string } | undefined {
	if (d?.role !== "assistant" || !(d.time?.created ?? d.metadata?.time?.created)) return undefined;
	const a = d.metadata?.assistant ?? d;
	const row = toRow({
		rowId,
		sessionId,
		created: d.time?.created ?? d.metadata?.time?.created,
		provider: a.providerID,
		model: a.modelID,
		variant: a.variant,
		input: a.tokens?.input,
		output: a.tokens?.output,
		reasoning: a.tokens?.reasoning,
		cacheRead: a.tokens?.cache?.read,
		cacheWrite: a.tokens?.cache?.write,
		cost: a.cost,
		errorName: (d.error ?? d.metadata?.error)?.name,
		agent: d.agent ?? d.mode,
	});
	return { row, dir: s(a.path?.root ?? a.path?.cwd) };
}

/** The legacy JSON trees but the messages in `inDatabases`, one tree per session, priced like database rows. */
export function readOpencodeLegacy(
	home: string,
	known: readonly string[],
	inDatabases: ReadonlySet<string>,
): OpencodeTree[] {
	const sessions = new Map<string, Session>();
	const rows: Row[] = [];
	for (const root of legacyRoots(home)) {
		for (const sessionId of readdirSync(root).sort()) {
			let dir = "";
			let created = Number.POSITIVE_INFINITY;
			for (const name of readdirSync(join(root, sessionId)).filter((x) => x.endsWith(".json"))) {
				const rowId = name.slice(0, -".json".length);
				if (inDatabases.has(rowId)) continue;
				let d: Record<string, any>;
				try {
					d = JSON.parse(readFileSync(join(root, sessionId, name), "utf8"));
				} catch {
					continue;
				}
				const read = legacyRow(rowId, sessionId, d);
				if (!read) continue;
				dir ||= read.dir;
				created = Math.min(created, read.row.created);
				rows.push(read.row);
			}
			if (Number.isFinite(created) && !sessions.has(sessionId)) {
				const session = { id: sessionId, parent: "", dir, title: "", agent: "", created, updated: 0 };
				sessions.set(sessionId, { ...session, counters: undefined });
			}
		}
	}
	const apart = new Set(known);
	for (const r of rows) if (r.reasoning > r.output) apart.add(`${r.provider}/${r.model}`);
	return treesOf([...sessions.keys()], sessions, rows, new Map(), apart);
}
