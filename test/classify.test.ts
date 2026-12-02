import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyChange } from "../src/classify.ts";
import { createAccount, emptyStore } from "../src/store.ts";

const now = 1_000_000_000_000;
const oauth = (n: number, expires = now + 3600_000, extra: object = {}) => ({ type: "oauth", access: `a${n}`, refresh: `r${n}`, expires, ...extra });

test("unchanged and logout", () => {
	const store = emptyStore();
	assert.equal(classifyChange({ provider: "p", store, oldCredential: oauth(1), newCredential: oauth(1), now }).kind, "unchanged");
	assert.equal(classifyChange({ provider: "p", store, oldCredential: oauth(1), newCredential: undefined, now }).kind, "logout");
});

test("exact credential of a saved account -> known (switch from another process)", () => {
	const store = emptyStore();
	const b = createAccount(store, "p", "b", oauth(2), undefined, now);
	const r = classifyChange({ provider: "p", store, oldCredential: oauth(1), newCredential: oauth(2), now });
	assert.deepEqual(r, { kind: "known", accountId: b.id, via: "hash" });
});

test("identity match -> known even when tokens changed", () => {
	const store = emptyStore();
	const a = createAccount(store, "p", "a", oauth(1), { key: "id-a", label: "A" }, now);
	store.active.p = a.id;
	const r = classifyChange({ provider: "p", store, oldCredential: oauth(1), newCredential: oauth(9), oldIdentity: "id-a", newIdentity: "id-a", now });
	assert.equal(r.kind, "known");
});

test("same email, different org -> new", () => {
	const store = emptyStore();
	const a = createAccount(store, "p", "a", oauth(1), { key: "user:org1", label: "A" }, now);
	store.active.p = a.id;
	const r = classifyChange({ provider: "p", store, oldCredential: oauth(1), newCredential: oauth(2), oldIdentity: "user:org1", newIdentity: "user:org2", now });
	assert.equal(r.kind, "new");
});

test("no identity: expiring token replaced -> refresh of active", () => {
	const store = emptyStore();
	const old = oauth(1, now + 60_000);
	const a = createAccount(store, "p", "a", old, undefined, now);
	store.active.p = a.id;
	const r = classifyChange({ provider: "p", store, oldCredential: old, newCredential: oauth(2), now });
	assert.deepEqual(r, { kind: "known", accountId: a.id, via: "refresh" });
});

test("no identity: fresh token replaced -> new login", () => {
	const store = emptyStore();
	const old = oauth(1, now + 5 * 3600_000);
	const a = createAccount(store, "p", "a", old, undefined, now);
	store.active.p = a.id;
	assert.equal(classifyChange({ provider: "p", store, oldCredential: old, newCredential: oauth(2), now }).kind, "new");
});

test("accountId change is never a refresh", () => {
	const store = emptyStore();
	const old = oauth(1, now + 60_000, { accountId: "w1" });
	assert.equal(classifyChange({ provider: "p", store, oldCredential: old, newCredential: oauth(2, now + 3600_000, { accountId: "w2" }), now }).kind, "new");
});

test("refresh of untracked credential -> ignored", () => {
	const store = emptyStore();
	assert.equal(classifyChange({ provider: "p", store, oldCredential: oauth(1, now + 1000), newCredential: oauth(2), now }).kind, "refresh");
	assert.equal(classifyChange({ provider: "p", store, oldCredential: oauth(1), newCredential: oauth(2), oldIdentity: "x", newIdentity: "x", now }).kind, "refresh");
});

test("first login for a provider -> new", () => {
	assert.equal(classifyChange({ provider: "p", store: emptyStore(), oldCredential: undefined, newCredential: oauth(1), now }).kind, "new");
});

test("api key replaced -> new", () => {
	const r = classifyChange({ provider: "p", store: emptyStore(), oldCredential: { type: "api_key", key: "k1" }, newCredential: { type: "api_key", key: "k2" }, now });
	assert.equal(r.kind, "new");
});
