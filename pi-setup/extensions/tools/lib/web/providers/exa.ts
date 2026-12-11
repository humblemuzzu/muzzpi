/** Exa Search API: POST /search. https://exa.ai/docs/reference/search.md */

import { clip, clipWords, kindForStatus, parseJson, postJson, ProviderError, retryAfterSec, type HttpResponse } from "../http";
import { freshnessStart, type Hit, type ProviderCall, type ProviderResult, type SearchMode, type SearchProvider } from "../types";

export const EXA_ENDPOINT = "https://api.exa.ai/search";

const MAX_QUERY_CHARS = 4096;
const MAX_RESULTS = 100;
const MAX_ADDITIONAL_QUERIES = 10;
const MAX_DOMAINS = 1200;
const TEXT_FALLBACK_CHARS = 4000;

const SEARCH_TYPE: Record<SearchMode, "lite" | "auto" | "deep"> = {
	fast: "lite",
	"one-shot": "auto",
	agentic: "deep",
};

interface ExaResult {
	url: string;
	title?: string;
	publishedDate?: string;
	highlights?: string[];
	text?: string;
}

interface ExaNotice {
	code?: string;
	message?: string;
}

interface ExaResponse {
	results: ExaResult[];
	costDollars?: { total?: number };
	notices?: ExaNotice[];
}

interface ExaErrorBody {
	error?: string;
	message?: string;
	tag?: string;
}

export function exaBody(call: ProviderCall): { body: Record<string, unknown>; notes: string[] } {
	const req = call.request;
	const notes: string[] = [];
	const type = SEARCH_TYPE[req.mode];
	const objective = clipWords(req.objective, MAX_QUERY_CHARS);

	// On lite/auto, a single keyword query pairs with the broader objective;
	// multiple queries stay with the full natural-language objective because
	// additionalQueries is only accepted on deep search types.
	const singleQuery = type !== "deep" && req.queries.length === 1 ? clipWords(req.queries[0], MAX_QUERY_CHARS) : undefined;
	const query = singleQuery || objective;

	const body: Record<string, unknown> = {
		query,
		type,
		numResults: Math.min(req.maxResults, MAX_RESULTS),
		contents: { highlights: true },
	};
	if (objective && objective !== query) body.objective = objective;
	if (type === "deep" && req.queries.length) {
		body.additionalQueries = req.queries.slice(0, MAX_ADDITIONAL_QUERIES);
		if (req.queries.length > MAX_ADDITIONAL_QUERIES) {
			notes.push(`Exa ran the first ${MAX_ADDITIONAL_QUERIES} of ${req.queries.length} search_queries`);
		}
	}
	if (req.includeDomains.length) body.includeDomains = req.includeDomains.slice(0, MAX_DOMAINS);
	if (req.excludeDomains.length) body.excludeDomains = req.excludeDomains.slice(0, MAX_DOMAINS);
	if (req.freshness) body.startPublishedDate = `${freshnessStart(req.freshness)}T00:00:00.000Z`;
	if (req.country) body.userLocation = req.country.toUpperCase();
	if (req.languages.length) notes.push("Exa has no language filter; languages ignored");

	return { body, notes };
}

function exaError(res: HttpResponse): ProviderError {
	let parsed: ExaErrorBody = {};
	try {
		parsed = JSON.parse(res.text) as ExaErrorBody;
	} catch {}
	const tag = parsed.tag;
	const message = `${tag ? `${tag}: ` : ""}${clip(parsed.error ?? parsed.message ?? res.text, 300)}`;
	const retry = retryAfterSec(res.headers);
	if (res.status === 402 || tag === "X402_PAYMENT_REQUIRED") return new ProviderError("credits", message, res.status);
	return new ProviderError(kindForStatus(res.status), message, res.status, retry);
}

function toHit(r: ExaResult): Hit {
	const highlights = Array.isArray(r.highlights) ? r.highlights.map((h) => h.trim()).filter(Boolean) : [];
	const text = r.text?.trim();
	const passages = highlights.length
		? highlights
		: text
			? [text.length > TEXT_FALLBACK_CHARS ? `${text.slice(0, TEXT_FALLBACK_CHARS)}…` : text]
			: [];
	return {
		url: r.url,
		title: r.title || r.url,
		date: r.publishedDate ? r.publishedDate.slice(0, 10) : undefined,
		passages,
	};
}

export function createExaProvider(): SearchProvider {
	return {
		id: "exa",
		label: "Exa",
		keyEnv: "EXA_API_KEY",
		async search(call: ProviderCall): Promise<ProviderResult> {
			const { body, notes } = exaBody(call);
			const res = await postJson(call.endpoint, {
				headers: { Authorization: `Bearer ${call.key}` },
				body,
				timeoutMs: call.timeoutMs,
				signal: call.signal,
			});
			if (res.status !== 200) throw exaError(res);
			const data = parseJson<ExaResponse>(res, "Exa");
			if (!Array.isArray(data.results)) {
				throw new ProviderError("invalid_response", `Exa returned no results array: ${clip(res.text, 200)}`);
			}
			// Per Exa docs, notices are written for the model; warnings are developer-only and never forwarded.
			if (Array.isArray(data.notices)) {
				for (const notice of data.notices) {
					const msg = notice.message?.trim();
					if (msg) notes.push(`Exa: ${msg}`);
				}
			}
			const costUsd = typeof data.costDollars?.total === "number" ? data.costDollars.total : 0;
			return { hits: data.results.map(toHit), costUsd, notes };
		},
	};
}
