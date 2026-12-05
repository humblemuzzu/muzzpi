import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { UsageTokens } from "../call";
import { hexBytes, n, type SqlQuery, s } from "../sqlite";
import { type AgyConversation, type AgyRows, agyConversation, agyTranscriptCalls } from "./agy";

/** One conversation's files under an agy data dir (`~/.gemini/antigravity-cli`, `~/.gemini/antigravity`). */
export interface AgyConversationFiles {
	readonly id: string;
	/** Where its database is or was: a deleted database's calls stay in a host's ledger under this path. */
	readonly dbPath: string;
	readonly db: string | undefined;
	readonly transcript: string | undefined;
}

function transcriptOf(root: string, id: string): string | undefined {
	const path = join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
	return existsSync(path) ? path : undefined;
}

/** Every conversation with a database, a brain transcript, or both. Encrypted `.pb` conversations cannot be read. */
export function agyConversations(roots: readonly string[]): AgyConversationFiles[] {
	const out = new Map<string, AgyConversationFiles>();
	for (const root of roots) {
		const conversations = join(root, "conversations");
		for (const name of existsSync(conversations) ? readdirSync(conversations).filter((x) => x.endsWith(".db")) : []) {
			const id = basename(name, ".db");
			const db = join(conversations, name);
			out.set(id, { id, dbPath: db, db, transcript: transcriptOf(root, id) });
		}
		const brain = join(root, "brain");
		for (const id of existsSync(brain) ? readdirSync(brain) : []) {
			if (out.has(id)) continue;
			const transcript = transcriptOf(root, id);
			if (transcript) out.set(id, { id, dbPath: join(conversations, `${id}.db`), db: undefined, transcript });
		}
	}
	return [...out.values()];
}

async function rowsOf(query: SqlQuery): Promise<AgyRows | undefined> {
	const tables = new Set((await query("SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => s(r.name)));
	if (!tables.has("steps") && !tables.has("gen_metadata")) return undefined;
	const steps = tables.has("steps")
		? (
				await query("SELECT idx, step_type AS type, hex(metadata) AS metadata FROM steps WHERE metadata IS NOT NULL")
			).map((r) => ({ idx: n(r.idx), type: n(r.type), metadata: hexBytes(r.metadata) }))
		: [];
	const gens = tables.has("gen_metadata")
		? (await query("SELECT idx, hex(data) AS data FROM gen_metadata")).map((r) => ({
				idx: n(r.idx),
				data: hexBytes(r.data),
			}))
		: [];
	const [trajectory] = tables.has("trajectory_metadata_blob")
		? await query("SELECT hex(data) AS data FROM trajectory_metadata_blob LIMIT 1")
		: [];
	return { steps, gens, trajectory: hexBytes(trajectory?.data) };
}

/**
 * One conversation's calls: its database's (through `query`, absent when the database is gone), plus what its
 * transcript records beyond them. `retained` are calls a since-deleted database left in the ledger, which the
 * transcript must not count again.
 */
export async function readAgyConversation(
	query: SqlQuery | undefined,
	files: AgyConversationFiles,
	fallbackMs: number,
	retained: readonly UsageTokens[],
): Promise<AgyConversation> {
	const rows = query ? await rowsOf(query) : undefined;
	const conversation = rows
		? agyConversation(files.id, rows, fallbackMs)
		: { calls: [], cwd: "", subagent: false, parentId: "" };
	if (files.transcript) {
		const lines = readFileSync(files.transcript, "utf8")
			.split("\n")
			.filter((line) => line.includes("_tokens"));
		const known = [...conversation.calls.map((c) => c.tokens), ...retained];
		conversation.calls.push(...agyTranscriptCalls(files.id, lines, known, conversation.subagent));
	}
	return conversation;
}
