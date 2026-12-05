import { existsSync } from "node:fs";

/** Runs one statement on a host's read-only connection and answers its rows as plain objects. */
export type SqlQuery = (sql: string) => Promise<ReadonlyArray<Record<string, unknown>>>;

export function sqlText(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

export function sqlList(values: readonly string[]): string {
	return values.map(sqlText).join(",");
}

/** A URI that opens the file exactly as it is, creating nothing beside it. */
export function immutableUri(path: string): string {
	return `file:${path.split("/").map(encodeURIComponent).join("/")}?immutable=1`;
}

/**
 * How to open another program's WAL-mode database without writing to it. While its `-wal` exists the database is
 * live and a read-only open sees every committed row. Without it the agent is idle and the file holds everything,
 * but a read-only open fails (it cannot create `-shm`), so it is opened immutable.
 */
export function readTarget(path: string): string {
	return existsSync(`${path}-wal`) ? path : immutableUri(path);
}

/** A column as a number, whether the driver answered a number or text (the sqlite3 shell's JSON). */
export function n(value: unknown): number {
	const v = typeof value === "number" ? value : typeof value === "string" && value !== "" ? Number(value) : 0;
	return Number.isFinite(v) ? v : 0;
}

export function s(value: unknown): string {
	return typeof value === "string" ? value : value === null || value === undefined ? "" : String(value);
}

/** A BLOB the statement selected as `hex(...)`. */
export function hexBytes(value: unknown): Uint8Array | null {
	if (typeof value !== "string" || value.length === 0) return null;
	return Uint8Array.from(Buffer.from(value, "hex"));
}
