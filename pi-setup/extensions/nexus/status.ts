export interface NexusStatus {
	cliVersion?: string;
	signedIn?: boolean;
	email?: string;
	accountId?: string;
	reason?: string;
	keyExpiresAt?: string;
	activeKeySource?: string;
	backendLabel?: string;
	keychainPresent?: boolean;
	inferenceHost?: string;
}

export function parseNexusStatus(raw: string): NexusStatus | undefined {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const root = value as Record<string, unknown>;
	const auth = root.auth && typeof root.auth === "object" && !Array.isArray(root.auth) ? (root.auth as Record<string, unknown>) : {};
	const environment =
		root.environment && typeof root.environment === "object" && !Array.isArray(root.environment)
			? (root.environment as Record<string, unknown>)
			: {};
	const residency =
		root.residency && typeof root.residency === "object" && !Array.isArray(root.residency)
			? (root.residency as Record<string, unknown>)
			: undefined;
	const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
	return {
		cliVersion: text(environment.cliVersion),
		signedIn: typeof auth.signedIn === "boolean" ? auth.signedIn : undefined,
		email: text(auth.email),
		accountId: text(auth.accountId),
		reason: text(auth.reason),
		keyExpiresAt: text(root.keyExpiresAt),
		activeKeySource: text(root.activeKeySource),
		backendLabel: text(root.backendLabel),
		keychainPresent: typeof root.keychainPresent === "boolean" ? root.keychainPresent : undefined,
		inferenceHost: residency ? text(residency.inferenceHost) : undefined,
	};
}

function span(ms: number): string {
	const hours = Math.max(1, Math.round(ms / 3_600_000));
	if (hours < 48) return `${hours} h`;
	return `${Math.round(ms / 86_400_000)} days`;
}

/** e.g. "expires Dec 26, 2026, 9:00 AM (in 6 days)" — undefined when absent or unparseable. */
export function describeExpiry(iso: string | undefined, now = Date.now()): string | undefined {
	if (!iso) return undefined;
	const at = Date.parse(iso);
	if (!Number.isFinite(at)) return undefined;
	const when = new Date(at).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
	const diff = at - now;
	return diff <= 0 ? `expired ${when} (${span(-diff)} ago)` : `expires ${when} (in ${span(diff)})`;
}

export function describeSignIn(status: NexusStatus | undefined): string {
	if (!status) return "Nexus status: unreadable";
	if (status.signedIn === false) return `Nexus: not signed in${status.reason ? ` (${status.reason})` : ""}`;
	if (status.signedIn === true) {
		const who = status.email ?? status.accountId ?? "account";
		return `Nexus: signed in as ${who}${status.email && status.accountId ? ` (${status.accountId})` : ""}`;
	}
	return `Nexus: sign-in state unknown (${status.activeKeySource ?? "no key source"})`;
}
