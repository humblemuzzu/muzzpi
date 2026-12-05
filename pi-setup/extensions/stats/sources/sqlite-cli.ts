import { spawn } from "node:child_process";
import { immutableUri, readTarget, type SqlQuery } from "../core/sqlite";

/**
 * Another program's SQLite database through the `sqlite3` CLI, in a child process so pi's thread never blocks on it.
 * Opened read-only; see `readTarget` for why an idle database is opened immutable. A live database whose WAL index
 * cannot be read falls back to the file as last checkpointed, the best consistent read left.
 */

function run(target: string, sql: string, signal?: AbortSignal): Promise<Array<Record<string, unknown>>> {
	return new Promise((resolve, reject) => {
		const child = spawn("sqlite3", ["-readonly", "-batch", "-json", "-cmd", ".timeout 5000", target, sql], { stdio: ["ignore", "pipe", "pipe"], signal });
		const out: string[] = [];
		let err = "";
		child.stdout.setEncoding("utf8").on("data", (d: string) => out.push(d));
		child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
		child.on("error", (e: NodeJS.ErrnoException) => reject(e.code === "ENOENT" ? new Error("sqlite3 is not on PATH") : e));
		child.on("close", (code) => {
			if (code !== 0) return reject(new Error(err.trim().split("\n")[0] || `sqlite3 exited ${code}`));
			const text = out.join("").trim();
			try {
				resolve(text ? JSON.parse(text) : []);
			} catch (e) {
				reject(e);
			}
		});
	});
}

export function cliQuery(path: string, signal?: AbortSignal): SqlQuery {
	let target = readTarget(path);
	return async (sql) => {
		try {
			return await run(target, sql, signal);
		} catch (e) {
			if (target !== path || !/unable to open|disk I\/O/i.test(String((e as Error).message))) throw e;
			target = immutableUri(path);
			return run(target, sql, signal);
		}
	};
}
