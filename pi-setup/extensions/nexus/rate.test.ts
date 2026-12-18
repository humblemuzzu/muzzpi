import { describe, expect, test } from "bun:test";
import { normalizeGatewayUrl, normalizeRateReason, parseRateArgs, rateSession, USAGE_MESSAGE } from "./rate";

function reply(status: number, body: unknown = "", headers: Record<string, string> = {}): Response {
	return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
}

function fakeGateway(handler: (url: string, init: RequestInit | undefined) => Response) {
	const calls: { url: string; init?: RequestInit }[] = [];
	const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
		calls.push({ url: String(url), init });
		return handler(String(url), init);
	}) as typeof fetch;
	return { fetchFn, calls };
}

describe("/rate", () => {
	test("parses good and bad with a sanitized reason", () => {
		expect(parseRateArgs("good too slow at tests")).toEqual({ ok: true, grade: "good", reason: "too slow at tests" });
		expect(parseRateArgs("BAD")).toEqual({ ok: true, grade: "bad", reason: "" });
		expect(parseRateArgs("great")).toEqual({ ok: false, usageError: true });
		expect(normalizeRateReason("a\u0007b")).toBe("a b");
		expect(normalizeRateReason("x".repeat(5000)).length).toBe(4096);
	});

	test("only the Fireworks gateway is accepted, or loopback for tests", () => {
		expect(normalizeGatewayUrl(undefined)).toBe("https://api.fireworks.ai");
		expect(normalizeGatewayUrl("https://us.api.fireworks.ai/")).toBe("https://us.api.fireworks.ai");
		expect(normalizeGatewayUrl("https://evil.example.com")).toBe("");
		expect(normalizeGatewayUrl("https://docs.fireworks.ai")).toBe("");
		expect(normalizeGatewayUrl("http://localhost:1234", { allowLoopback: true })).toBe("http://localhost:1234");
	});

	test("a bad or missing grade answers with the usage line", async () => {
		const result = await rateSession({ args: "meh", sessionId: "sess-1", apiKey: "fw_key" });
		expect(result).toEqual({ ok: false, message: USAGE_MESSAGE });
	});

	test("sends the rating to the account's signals:batch and reports a recorded reason", async () => {
		const { fetchFn, calls } = fakeGateway((url) => {
			if (url.endsWith("/verifyApiKey")) return reply(200, "", { "x-fireworks-account-id": "accounts/acct-2" });
			return reply(200, { signals: [{ signal_name: "user_rating_reason" }] });
		});
		const result = await rateSession({
			args: "good solid run",
			sessionId: "sess-1",
			apiKey: "fw_key",
			fetchFn,
			cache: {},
		});
		expect(result).toEqual({ ok: true, message: "✓ Rating and feedback recorded ($0 tokens).", status: 200 });
		expect(calls[1]!.url).toBe("https://api.fireworks.ai/v1/accounts/acct-2/signals:batch");
		expect(calls[1]!.init?.headers).toEqual({ "Content-Type": "application/json", "X-Api-Key": "fw_key" });
		const body = JSON.parse(String(calls[1]!.init?.body));
		expect(body.signals[0]).toMatchObject({ session_id: "sess-1", grade: "good", reason: "solid run" });
	});

	test("retries without the reason when the account rejects feedback text, and 409 is success", async () => {
		let posts = 0;
		const retry = fakeGateway((url) => {
			if (url.endsWith("/verifyApiKey")) return reply(200, "", { "x-fireworks-account-id": "acct-3" });
			posts += 1;
			return posts === 1 ? reply(403) : reply(200, { signals: [] });
		});
		const result = await rateSession({ args: "bad missed the bug", sessionId: "s-2", apiKey: "fw_key", fetchFn: retry.fetchFn });
		expect(result).toEqual({ ok: true, message: "✓ Rating recorded ($0 tokens; feedback text is not enabled for this account).", status: 200 });
		expect(JSON.parse(String(retry.calls[2]!.init?.body)).signals[0].reason).toBeUndefined();

		const conflict = fakeGateway((url) => (url.endsWith("/verifyApiKey") ? reply(200, "", { "x-fireworks-account-id": "acct-3" }) : reply(409)));
		const again = await rateSession({ args: "good", sessionId: "s-2", apiKey: "fw_key", fetchFn: conflict.fetchFn });
		expect(again.ok).toBe(true);
	});

	test("reports a rejected key and honours NEXUS_RATINGS=0", async () => {
		const rejected = fakeGateway(() => reply(401));
		const result = await rateSession({ args: "good", sessionId: "s-1", apiKey: "fw_key", fetchFn: rejected.fetchFn });
		expect(result).toEqual({
			ok: false,
			message: "Could not record rating: Fireworks API key was rejected — run `nexus login`.",
		});
		const disabled = await rateSession({ args: "good", sessionId: "s-1", apiKey: "fw_key", env: { NEXUS_RATINGS: "0" } });
		expect(disabled.message).toBe("Session ratings are disabled (NEXUS_RATINGS=0).");
	});
});
