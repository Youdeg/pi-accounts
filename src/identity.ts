/**
 * Best-effort "who is this credential" detection.
 *
 * The identity key lets us tell a token refresh (same account, new tokens)
 * apart from a login into a different account / seat / workspace, even when
 * both use the same e-mail. Nothing here is required: when an identity cannot
 * be determined, callers fall back to expiry heuristics.
 */
import { credentialHash, sha256, type Credential } from "./files.ts";

export interface Identity {
	/** Stable key, e.g. account uuid + organization/workspace id. */
	key: string;
	/** Human readable hint, e.g. "me@corp.com · Acme Team". */
	label: string;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

function decodeJwt(token: unknown): Record<string, any> | undefined {
	if (typeof token !== "string") return undefined;
	const parts = token.split(".");
	if (parts.length !== 3) return undefined;
	try {
		return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf-8"));
	} catch {
		return undefined;
	}
}

function short(id: string, n = 8): string {
	return id.length > n ? id.slice(0, n) : id;
}

async function anthropicProfile(access: string, fetchImpl: FetchLike): Promise<Identity | undefined> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 6_000);
	try {
		const res = await fetchImpl("https://api.anthropic.com/api/oauth/profile", {
			headers: {
				Authorization: `Bearer ${access}`,
				"anthropic-beta": "oauth-2025-04-20",
				"Content-Type": "application/json",
			},
			signal: controller.signal,
		});
		if (!res.ok) return undefined;
		const body = (await res.json()) as any;
		const account = body?.account ?? {};
		const org = body?.organization ?? {};
		if (!account.uuid && !org.uuid) return undefined;
		const email = account.email ?? account.email_address ?? account.display_name ?? "anthropic";
		const parts = [email];
		if (org.name) parts.push(org.name);
		if (org.seat_tier) parts.push(String(org.seat_tier));
		return { key: `anthropic:${account.uuid ?? "?"}:${org.uuid ?? "?"}`, label: parts.join(" · ") };
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

function jwtIdentity(provider: string, credential: Credential): Identity | undefined {
	const claims = decodeJwt(credential.access) ?? decodeJwt(credential.idToken) ?? decodeJwt(credential.id_token);
	const accountIdField = typeof credential.accountId === "string" ? credential.accountId : undefined;
	if (!claims) {
		return accountIdField ? { key: `${provider}:acct:${accountIdField}`, label: `account ${short(accountIdField)}` } : undefined;
	}
	const auth = claims["https://api.openai.com/auth"] ?? {};
	const profile = claims["https://api.openai.com/profile"] ?? {};
	const user = auth.chatgpt_user_id ?? auth.user_id ?? claims.sub;
	const workspace = auth.chatgpt_account_id ?? accountIdField;
	const email = profile.email ?? claims.email;
	if (!user && !workspace && !email) return undefined;
	const labelParts: string[] = [];
	if (email) labelParts.push(String(email));
	if (auth.chatgpt_plan_type) labelParts.push(String(auth.chatgpt_plan_type));
	if (workspace) labelParts.push(short(String(workspace)));
	return {
		key: `${provider}:${user ?? email ?? "?"}:${workspace ?? "-"}`,
		label: labelParts.join(" · ") || provider,
	};
}

const cache = new Map<string, Identity | null>();

export async function identify(
	provider: string,
	credential: Credential | undefined,
	fetchImpl: FetchLike = fetch,
): Promise<Identity | undefined> {
	if (!credential) return undefined;
	const hash = credentialHash(credential)!;
	const cacheKey = `${provider}:${hash}`;
	if (cache.has(cacheKey)) return cache.get(cacheKey) ?? undefined;

	let result: Identity | undefined;
	if (credential.type === "api_key") {
		const key = typeof credential.key === "string" ? credential.key : JSON.stringify(credential);
		const tail = key.startsWith("!") ? "command" : `…${key.slice(-4)}`;
		result = { key: `${provider}:apikey:${sha256(key).slice(0, 16)}`, label: `API key ${tail}` };
	} else if (credential.type === "oauth") {
		const access = credential.access;
		if (typeof access === "string" && access.startsWith("sk-ant-")) {
			result = await anthropicProfile(access, fetchImpl);
		} else {
			result = jwtIdentity(provider, credential);
		}
	}
	// Do not cache network failures forever; a later call may succeed.
	if (result || credential.type !== "oauth" || !String(credential.access ?? "").startsWith("sk-ant-")) {
		cache.set(cacheKey, result ?? null);
	}
	if (cache.size > 200) cache.delete(cache.keys().next().value!);
	return result;
}
