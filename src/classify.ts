/**
 * Decide what an auth.json change for one provider means.
 *
 *  - "unchanged": nothing to do
 *  - "logout":    credential removed
 *  - "known":     the credential belongs to a saved account (switch by another
 *                 process, token refresh, or re-login into the same account) -> sync it
 *  - "refresh":   token refresh of an untracked credential -> ignore
 *  - "new":       a login into an account we do not know -> ask the user
 */
import { credentialHash, type Credential } from "./files.ts";
import { activeAccount, findByHash, findByIdentity, type StoreData } from "./store.ts";

export type ChangeKind =
	| { kind: "unchanged" }
	| { kind: "logout" }
	| { kind: "known"; accountId: string; via: "hash" | "identity" | "refresh" }
	| { kind: "refresh" }
	| { kind: "new" };

/** Pi refreshes OAuth tokens ~5 minutes before expiry; anything inside this window is "about to refresh". */
export const REFRESH_WINDOW_MS = 15 * 60_000;

export interface ClassifyInput {
	provider: string;
	store: StoreData;
	oldCredential: Credential | undefined;
	newCredential: Credential | undefined;
	oldIdentity?: string;
	newIdentity?: string;
	now?: number;
}

export function looksLikeRefresh(oldCred: Credential | undefined, newCred: Credential, now: number): boolean {
	if (!oldCred || oldCred.type !== "oauth" || newCred.type !== "oauth") return false;
	const expires = typeof oldCred.expires === "number" ? oldCred.expires : undefined;
	if (expires === undefined) return false;
	// Account-scoped OAuth (e.g. ChatGPT workspaces) keeps its accountId across refreshes.
	if (oldCred.accountId !== undefined && oldCred.accountId !== newCred.accountId) return false;
	return expires <= now + REFRESH_WINDOW_MS;
}

export function classifyChange(input: ClassifyInput): ChangeKind {
	const { provider, store, oldCredential, newCredential, oldIdentity, newIdentity } = input;
	const now = input.now ?? Date.now();
	const newHash = credentialHash(newCredential);
	if (newHash === credentialHash(oldCredential)) return { kind: "unchanged" };
	if (!newCredential) return { kind: "logout" };

	const exact = findByHash(store, provider, newHash);
	if (exact) return { kind: "known", accountId: exact.id, via: "hash" };

	const byIdentity = findByIdentity(store, provider, newIdentity);
	if (byIdentity) return { kind: "known", accountId: byIdentity.id, via: "identity" };

	const active = activeAccount(store, provider);
	const sameIdentity = !!newIdentity && !!oldIdentity && newIdentity === oldIdentity;
	const differentIdentity = !!newIdentity && !!oldIdentity && newIdentity !== oldIdentity;

	// Identity unknown for at least one side: fall back to "token was about to expire".
	const refresh = sameIdentity || (!differentIdentity && looksLikeRefresh(oldCredential, newCredential, now));
	if (refresh) {
		// Only attribute to the active account if the old credential was that account's.
		if (active && (credentialHash(active.credential) === credentialHash(oldCredential) || (oldIdentity && active.identity === oldIdentity))) {
			if (!newIdentity || !active.identity || active.identity === newIdentity) {
				return { kind: "known", accountId: active.id, via: "refresh" };
			}
		}
		return { kind: "refresh" };
	}
	return { kind: "new" };
}
