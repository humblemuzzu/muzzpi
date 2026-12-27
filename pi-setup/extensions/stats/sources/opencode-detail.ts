import { n, type SqlQuery, s, sqlList } from "../core/sqlite";

/**
 * What OpenCode's tables hold besides usage: tool calls, typed prompts and compactions, for the sessions being
 * rebuilt. A database mid-migration holds a message in both its 1.x tables (`message`, `part`) and its 2.x table
 * (`session_message`) under one id; the 2.x copy is used wherever it has the thing asked for.
 */

export interface OpencodeTool {
	session: string;
	message: string;
	/** When the message that made the call started: the instant of its call in the usage reader. */
	messageMs: number;
	name: string;
	status: string;
	start: number;
	end: number;
	command: string;
	filePath: string;
	patch: string;
}

export interface OpencodePrompt {
	session: string;
	message: string;
	ms: number;
	text: string;
}

export interface OpencodeDetail {
	tools: OpencodeTool[];
	prompts: OpencodePrompt[];
	compactions: Array<[session: string, ms: number]>;
}

const CHUNK = 400;
const f = (src: string, path: string) => `json_extract(${src}, '${path}')`;
const TOOL = (src: string) =>
	`${f(src, "$.state.status")} AS status, ${f(src, "$.state.time.start")} AS start, ${f(src, "$.state.time.end")} AS end, ${f(src, "$.state.input.command")} AS command, ${f(src, "$.state.input.filePath")} AS filePath, substr(${f(src, "$.state.input.patchText")}, 1, 20000) AS patch`;
const TYPED_TEXT = `(SELECT group_concat(t, char(10)) FROM (SELECT ${f("p.data", "$.text")} t FROM part p WHERE p.message_id = m.id AND p.data LIKE '{"type":"text"%' AND ${f("p.data", "$.synthetic")} IS NULL AND ${f("p.data", "$.text")} NOT LIKE 'Called the % tool with the following input:%' ORDER BY p.id))`;

function toTool(r: Record<string, unknown>): OpencodeTool {
	return {
		session: s(r.session),
		message: s(r.message),
		messageMs: n(r.messageMs),
		name: s(r.name),
		status: s(r.status),
		start: n(r.start),
		end: n(r.end),
		command: s(r.command),
		filePath: s(r.filePath),
		patch: s(r.patch),
	};
}

function toPrompt(r: Record<string, unknown>): OpencodePrompt {
	return { session: s(r.session), message: s(r.message), ms: n(r.ms), text: s(r.text) };
}

/** `newer`, then whatever `older` has for a key `newer` lacks. */
function preferNewer<T>(older: T[], newer: T[], key: (t: T) => string): T[] {
	const have = new Set(newer.map(key));
	return [...newer, ...older.filter((t) => !have.has(key(t)))];
}

async function chunked<T>(ids: readonly string[], read: (list: string) => Promise<T[]>): Promise<T[]> {
	const out: T[] = [];
	for (let i = 0; i < ids.length; i += CHUNK) out.push(...(await read(sqlList(ids.slice(i, i + CHUNK)))));
	return out;
}

export async function readOpencodeDetail(query: SqlQuery, ids: readonly string[]): Promise<OpencodeDetail> {
	const tables = new Set((await query("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => s(r.name)));
	const v1 = tables.has("message") && tables.has("part");
	const v2 = tables.has("session_message");
	const rows = async (sql: (list: string) => string) => chunked(ids, async (list) => [...(await query(sql(list)))]);
	const none = async () => [] as Array<Record<string, unknown>>;

	const [tools1, tools2, prompts1, prompts2, comps1, comps2] = await Promise.all([
		v1
			? rows((list) => `SELECT p.session_id AS session, p.message_id AS message, COALESCE(${f("m.data", "$.time.created")}, m.time_created) AS messageMs, ${f("p.data", "$.tool")} AS name, ${TOOL("p.data")} FROM part p JOIN message m ON m.id = p.message_id WHERE p.data LIKE '{"type":"tool"%' AND p.session_id IN (${list})`)
			: none(),
		v2
			? rows((list) => `SELECT sm.session_id AS session, sm.id AS message, COALESCE(${f("sm.data", "$.time.created")}, sm.time_created) AS messageMs, ${f("c.value", "$.name")} AS name, ${TOOL("c.value")} FROM session_message sm, json_each(sm.data, '$.content') c WHERE sm.type = 'assistant' AND ${f("c.value", "$.type")} = 'tool' AND sm.session_id IN (${list})`)
			: none(),
		v1
			? rows((list) => `SELECT m.session_id AS session, m.id AS message, COALESCE(${f("m.data", "$.time.created")}, m.time_created) AS ms, ${TYPED_TEXT} AS text FROM message m WHERE ${f("m.data", "$.role")} = 'user' AND m.session_id IN (${list})`)
			: none(),
		v2
			? rows((list) => `SELECT session_id AS session, id AS message, COALESCE(${f("data", "$.time.created")}, time_created) AS ms, ${f("data", "$.text")} AS text FROM session_message WHERE type = 'user' AND session_id IN (${list})`)
			: none(),
		v1 ? rows((list) => `SELECT session_id AS session, time_created AS ms FROM part WHERE data LIKE '{"type":"compaction"%' AND session_id IN (${list})`) : none(),
		v2 ? rows((list) => `SELECT session_id AS session, time_created AS ms FROM session_message WHERE type = 'compaction' AND session_id IN (${list})`) : none(),
	]);
	const comp = (r: Record<string, unknown>): [string, number] => [s(r.session), n(r.ms)];
	return {
		tools: preferNewer(tools1.map(toTool), tools2.map(toTool), (t) => t.message),
		prompts: preferNewer(prompts1.map(toPrompt), prompts2.map(toPrompt).filter((p) => p.text.trim()), (p) => p.message),
		compactions: preferNewer(comps1.map(comp), comps2.map(comp), ([session, ms]) => `${session}\t${ms}`),
	};
}
