import { createReadStream, existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Transform } from "node:stream";
import { type Ledger } from "../ledger";
import type { PriceBook } from "../pricing";
import type { Harness, SessionRecord } from "../record";

export interface LineEnv {
	prices: PriceBook;
	/** Turn identities already counted by any record of this harness, with what was counted (see `SessionRecord.dedup`). */
	seen: Map<string, string>;
	parentExists(p: string): boolean;
}

export interface FileSpec {
	harness: Harness;
	roots: string[];
	accept(file: string): boolean;
	/** Logical ledger source path for a file on disk (e.g. stripping `.zst` to match prior `.jsonl` records). */
	source?(file: string): string;
	/** Stream decompressor for compressed files; disables byte-offset resume when returned. */
	decompress?(file: string): Transform | undefined;
	/** A record for a file read from its first byte. */
	create(file: string): SessionRecord;
	line(rec: SessionRecord, line: Buffer, env: LineEnv): void;
	/** After a read: give the record its ledger key and session id. */
	finish(rec: SessionRecord): void;
}

export interface Progress {
	files: number;
	parsed: number;
	bytes: number;
	totalBytes: number;
}

export interface FileResult {
	records: SessionRecord[];
	changed: boolean;
}

/** Element-wise maximum of two CSV number lists; plain identities have empty values. */
function maxCsv(a: string | undefined, b: string): string {
	if (!a || !b) return a || b;
	const x = a.split(",").map(Number);
	const y = b.split(",").map(Number);
	return Array.from({ length: Math.max(x.length, y.length) }, (_, i) => Math.max(x[i] || 0, y[i] || 0)).join(",");
}

async function walk(root: string, accept: (f: string) => boolean): Promise<string[]> {
	const out: string[] = [];
	const stack = [root];
	while (stack.length) {
		const dir = stack.pop()!;
		let entries;
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const e of entries) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) stack.push(p);
			else if (e.isFile() && accept(p)) out.push(p);
		}
	}
	return out;
}

/** Deduplicate by logical source path, preferring the uncompressed file when both exist on disk. */
function dedupeByLogicalSource(files: string[], spec: FileSpec): Array<{ file: string; source: string }> {
	if (!spec.source) return files.map((file) => ({ file, source: file }));
	const chosen = new Map<string, string>();
	for (const file of files) {
		const source = spec.source(file);
		const prev = chosen.get(source);
		if (!prev || file === source) chosen.set(source, file);
	}
	return [...chosen].map(([source, file]) => ({ file, source }));
}

/** Sources only grow, so a record resumes where it stopped unless the file shrank or the byte before the offset is no longer a newline. */
async function canResume(file: string, rec: SessionRecord, size: number): Promise<boolean> {
	if (rec.offset === 0) return true;
	if (size < rec.offset) return false;
	const fh = await fs.open(file, "r").catch(() => undefined);
	if (!fh) return false;
	try {
		const buf = Buffer.alloc(1);
		await fh.read(buf, 0, 1, rec.offset - 1);
		return buf[0] === 0x0a;
	} finally {
		await fh.close();
	}
}

/** Feeds complete lines from `rec.offset` on; a partly written last line is left for the next run unless reading a compressed file. */
async function parseFrom(spec: FileSpec, file: string, rec: SessionRecord, env: LineEnv, onBytes: (n: number) => void, signal?: AbortSignal): Promise<void> {
	const transform = spec.decompress?.(file);
	const raw = createReadStream(file, transform ? { highWaterMark: 1 << 20 } : { start: rec.offset, highWaterMark: 1 << 20 });
	let source: AsyncIterable<Buffer>;
	if (transform) {
		raw.on("data", (chunk: Buffer | string) => onBytes(typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.length));
		raw.on("error", (err) => transform.destroy(err));
		source = raw.pipe(transform) as AsyncIterable<Buffer>;
	} else {
		source = raw as AsyncIterable<Buffer>;
	}
	let pending: Buffer[] = [];
	let consumed = transform ? 0 : rec.offset;
	try {
		for await (const chunk of source) {
			if (signal?.aborted) return;
			let start = 0;
			let nl = chunk.indexOf(0x0a, start);
			while (nl !== -1) {
				const piece = chunk.subarray(start, nl);
				const line = pending.length ? Buffer.concat([...pending, piece]) : piece;
				pending = [];
				consumed += line.length + 1;
				if (line.length) spec.line(rec, line, env);
				start = nl + 1;
				nl = chunk.indexOf(0x0a, start);
			}
			if (start < chunk.length) pending.push(chunk.subarray(start));
			if (!transform) onBytes(chunk.length);
		}
		if (transform && pending.length && !signal?.aborted) {
			const tail = Buffer.concat(pending);
			if (tail.length) spec.line(rec, tail, env);
		}
	} finally {
		raw.destroy();
		transform?.destroy();
	}
	rec.offset = transform ? 0 : consumed;
}

/**
 * Every matching file under the spec's roots, read incrementally against
 * the ledger. Files are read oldest first and share one `seen` map, so a
 * transcript that replays another's turns (a resume, a fork) counts none of
 * them twice.
 */
export async function ingestFiles(spec: FileSpec, ledger: Ledger | undefined, prices: PriceBook, onProgress: (p: Progress) => void, signal?: AbortSignal): Promise<FileResult> {
	const rawFiles = (await Promise.all(spec.roots.map((r) => walk(r, spec.accept)))).flat();
	const entries = dedupeByLogicalSource(rawFiles, spec);
	const stats = await Promise.all(entries.map(({ file }) => fs.stat(file).catch(() => undefined)));
	const cached = new Map((ledger?.records ?? []).map((r) => [r.source, r]));

	const keep: SessionRecord[] = [];
	const work: Array<{ file: string; rec: SessionRecord; resumePrev?: SessionRecord; fallback?: SessionRecord; size: number; mtimeMs: number; order: number }> = [];
	const present = new Set<string>();
	let totalBytes = 0;
	for (let i = 0; i < entries.length; i++) {
		const st = stats[i];
		if (!st) continue;
		const { file, source } = entries[i];
		present.add(source);
		const prev = cached.get(source);
		const fresh = !ledger?.stale && prev;
		if (prev && fresh && prev.size === st.size && prev.mtimeMs === st.mtimeMs) {
			keep.push(prev);
			continue;
		}
		const compressed = Boolean(spec.decompress && file !== source);
		const resume = !compressed && prev && fresh && (await canResume(file, prev, st.size));
		const rec = resume ? structuredClone(prev) : spec.create(source);
		work.push({
			file,
			rec,
			resumePrev: resume ? prev : undefined,
			fallback: prev,
			size: st.size,
			mtimeMs: st.mtimeMs,
			order: rec.startMs || st.birthtimeMs || st.mtimeMs,
		});
		totalBytes += compressed ? st.size : st.size - rec.offset;
	}

	const retained = (ledger?.records ?? []).filter((r) => !present.has(r.source));
	const seen = new Map<string, string>();
	for (const r of [...keep, ...work.flatMap((w) => (w.resumePrev ? [w.resumePrev] : [])), ...retained]) {
		for (const [k, v] of Object.entries(r.dedup)) seen.set(k, maxCsv(seen.get(k), v));
	}

	const parents = new Map<string, boolean>();
	const env: LineEnv = {
		prices,
		seen,
		parentExists: (p) => {
			let hit = parents.get(p);
			if (hit === undefined) parents.set(p, (hit = existsSync(p)));
			return hit;
		},
	};

	work.sort((a, b) => a.order - b.order);
	const progress: Progress = { files: entries.length, parsed: 0, bytes: 0, totalBytes };
	onProgress(progress);
	const current = [...keep];
	for (const item of work) {
		if (signal?.aborted) break;
		try {
			await parseFrom(spec, item.file, item.rec, env, (n) => {
				progress.bytes += n;
				onProgress(progress);
			}, signal);
		} catch {
			// unreadable since the walk: keep what the ledger had, and try again next time
			if (item.fallback) current.push(item.fallback);
			continue;
		}
		if (signal?.aborted) break;
		item.rec.size = item.size;
		item.rec.mtimeMs = item.mtimeMs;
		spec.finish(item.rec);
		current.push(item.rec);
		progress.parsed++;
		onProgress(progress);
	}

	const keys = new Set(current.map((r) => r.key));
	const records = [...current, ...retained.filter((r) => !keys.has(r.key))];
	return { records, changed: work.length > 0 || records.length !== (ledger?.records.length ?? 0) };
}
