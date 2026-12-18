import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	exportFireworksKey,
	readFireworksCredential,
	readNexusConfig,
	runNexus,
	savedProviderHeaders,
	writeFireworksCredential,
} from "./bridge";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "nexus-test-"));
}

function fakeNexus(dir: string, body: string): string {
	const bin = join(dir, "nexus");
	writeFileSync(bin, `#!/bin/sh\n${body}\n`);
	chmodSync(bin, 0o755);
	return bin;
}

describe("nexus CLI bridge", () => {
	test("exportFireworksKey returns only a Fireworks key", async () => {
		const dir = tempDir();
		const ok = fakeNexus(dir, 'printf "fw_test123"');
		expect(await exportFireworksKey({ bin: ok })).toBe("fw_test123");
		const firePass = fakeNexus(tempDir(), 'printf "fpk_test123"');
		expect(await exportFireworksKey({ bin: firePass })).toBeUndefined();
		const missing = await runNexus(["status"], { bin: join(dir, "absent") });
		expect(missing.missing).toBe(true);
		expect(missing.ok).toBe(false);
	});

	test("savedProviderHeaders reads the literal keys nexus auto saves", () => {
		expect(savedProviderHeaders({ anthropicApiKey: "sk-ant-1", openaiApiKey: " sk-2 " })).toEqual({
			"x-anthropic-api-key": "sk-ant-1",
			"x-openai-api-key": "sk-2",
		});
		expect(savedProviderHeaders({ anthropicApiKey: "", openaiApiKey: 42 })).toEqual({});
		expect(savedProviderHeaders({ anthropicApiKey: "{env:ANTHROPIC_API_KEY}", openaiApiKey: "{env:OPENAI_API_KEY}" })).toEqual({});
		expect(savedProviderHeaders({ anthropicApiKey: "sk-short" })).toEqual({});
		expect(savedProviderHeaders(undefined)).toEqual({});
	});

	test("auto.providers scopes the headers: fireworks adds the header, empty fails closed", () => {
		const keys = { anthropicApiKey: "sk-ant-1", openaiApiKey: "sk-2" };
		expect(savedProviderHeaders({ ...keys, auto: { providers: ["fireworks"] } })).toEqual({
			"x-nexus-providers": "fireworks",
		});
		expect(savedProviderHeaders({ ...keys, auto: { providers: null } })).toEqual({
			"x-anthropic-api-key": "sk-ant-1",
			"x-openai-api-key": "sk-2",
		});
		expect(savedProviderHeaders({ ...keys, auto: { providers: [] } })).toEqual({});
	});

	test("readNexusConfig tolerates a missing or broken file", () => {
		const dir = tempDir();
		expect(readNexusConfig(dir)).toBeUndefined();
		expect(savedProviderHeaders(readNexusConfig(dir))).toEqual({});
	});

	test("writeFireworksCredential keeps other providers and writes 0600", () => {
		const dir = tempDir();
		const authPath = join(dir, "auth.json");
		writeFileSync(authPath, JSON.stringify({ deepseek: { type: "api_key", key: "keep-me" } }));
		expect(writeFireworksCredential(authPath, "fw_abc")).toEqual({ ok: true, changed: true });
		const saved = JSON.parse(readFileSync(authPath, "utf8"));
		expect(saved.deepseek).toEqual({ type: "api_key", key: "keep-me" });
		expect(saved.fireworks).toEqual({ type: "api_key", key: "fw_abc", managedBy: "muzzpi-nexus" });
		expect(statSync(authPath).mode & 0o777).toBe(0o600);
		expect(readFireworksCredential(authPath)).toEqual({ key: "fw_abc", managedBy: "muzzpi-nexus" });
		expect(writeFireworksCredential(authPath, "fw_abc")).toEqual({ ok: true, changed: false });
	});

	test("writeFireworksCredential refuses an unparseable auth.json instead of overwriting it", () => {
		const dir = tempDir();
		const authPath = join(dir, "auth.json");
		writeFileSync(authPath, "{ not json");
		const result = writeFireworksCredential(authPath, "fw_abc");
		expect(result.ok).toBe(false);
		expect(readFileSync(authPath, "utf8")).toBe("{ not json");
	});
});
