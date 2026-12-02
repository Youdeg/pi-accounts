/**
 * Account store: all saved logins, which one is active per provider, cooldowns.
 * Lives in <agentDir>/pi-accounts/store.json (mode 0600, contains secrets).
 */
import { randomUUID } from "node:crypto";
import { credentialHash, type Credential } from "./files.ts";
import type { Identity } from "./identity.ts";

export interface Account {
	id: string;
	provider: string;
	label: string;
	credential: Credential;
	identity?: string;
	identityLabel?: string;
	addedAt: number;
	updatedAt: number;
	/** Auto-switch will not pick this account before this time (ms epoch). */
	cooldownUntil?: number;
	cooldownReason?: string;
	/** When the latest limit was recorded (de-duplicates one failure reported twice). */
	limitedAt?: number;
}

export interface StoreData {
	version: 1;
	accounts: Account[];
	/** provider -> account id currently written to auth.json */
	active: Record<string, string>;
	/** provider -> credential hash already handled as a "new login" (cross-process de-dup of prompts) */
	claims: Record<string, string>;
}

export function emptyStore(): StoreData {
	return { version: 1, accounts: [], active: {}, claims: {} };
}

export function normalizeStore(data: Partial<StoreData> | undefined): StoreData {
	return {
		version: 1,
		accounts: Array.isArray(data?.accounts) ? data!.accounts : [],
		active: data?.active && typeof data.active === "object" ? data.active : {},
		claims: data?.claims && typeof data.claims === "object" ? data.claims : {},
	};
}

export function providerAccounts(store: StoreData, provider: string): Account[] {
	return store.accounts.filter((a) => a.provider === provider);
}

export function activeAccount(store: StoreData, provider: string): Account | undefined {
	const id = store.active[provider];
	return id ? store.accounts.find((a) => a.id === id && a.provider === provider) : undefined;
}

export function findByHash(store: StoreData, provider: string, hash: string | undefined): Account | undefined {
	if (!hash) return undefined;
	return providerAccounts(store, provider).find((a) => credentialHash(a.credential) === hash);
}

export function findByIdentity(store: StoreData, provider: string, identity: string | undefined): Account | undefined {
	if (!identity) return undefined;
	return providerAccounts(store, provider).find((a) => a.identity === identity);
}

/** Resolve "label", "id", "provider/label" or "provider:label". Prefers `preferProvider` on ambiguity. */
export function resolveAccount(store: StoreData, query: string, preferProvider?: string): Account | undefined {
	const q = query.trim();
	if (!q) return undefined;
	const byId = store.accounts.find((a) => a.id === q);
	if (byId) return byId;
	const sep = q.search(/[/:]/);
	if (sep > 0) {
		const provider = q.slice(0, sep);
		const label = q.slice(sep + 1).toLowerCase();
		const hit = store.accounts.find((a) => a.provider === provider && a.label.toLowerCase() === label);
		if (hit) return hit;
	}
	const lower = q.toLowerCase();
	const matches = store.accounts.filter((a) => a.label.toLowerCase() === lower);
	if (matches.length <= 1) return matches[0];
	return matches.find((a) => a.provider === preferProvider) ?? matches[0];
}

export function uniqueLabel(store: StoreData, provider: string, wanted: string, exceptId?: string): string {
	const base = wanted.trim() || provider;
	const taken = new Set(providerAccounts(store, provider).filter((a) => a.id !== exceptId).map((a) => a.label.toLowerCase()));
	if (!taken.has(base.toLowerCase())) return base;
	for (let i = 2; ; i++) {
		const candidate = `${base} (${i})`;
		if (!taken.has(candidate.toLowerCase())) return candidate;
	}
}

export function createAccount(
	store: StoreData,
	provider: string,
	label: string,
	credential: Credential,
	identity: Identity | undefined,
	now = Date.now(),
): Account {
	const account: Account = {
		id: randomUUID().slice(0, 8),
		provider,
		label: uniqueLabel(store, provider, label),
		credential,
		identity: identity?.key,
		identityLabel: identity?.label,
		addedAt: now,
		updatedAt: now,
	};
	store.accounts.push(account);
	return account;
}

export function updateCredential(account: Account, credential: Credential, identity: Identity | undefined, now = Date.now()): boolean {
	const changed = credentialHash(account.credential) !== credentialHash(credential);
	if (changed) {
		account.credential = credential;
		account.updatedAt = now;
	}
	if (identity) {
		if (account.identity !== identity.key || account.identityLabel !== identity.label) {
			account.identity = identity.key;
			account.identityLabel = identity.label;
			return true;
		}
	}
	return changed;
}
