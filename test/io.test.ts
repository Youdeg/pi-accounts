import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialHash, modifyJson } from "../src/files.ts";
import { identify } from "../src/identity.ts";

test("modifyJson serializes concurrent writers", async () => {
	const file = join(mkdtempSync(join(tmpdir(), "pia-")), "x.json");
	await Promise.all(
		Array.from({ length: 20 }, () => modifyJson<{ n: number }, void>(file, { n: 0 }, (cur) => ({ next: { n: cur.n + 1 }, result: undefined }))),
	);
	assert.equal(JSON.parse(readFileSync(file, "utf-8")).n, 20);
});

test("credentialHash is key-order independent", () => {
	assert.equal(credentialHash({ type: "oauth", a: 1, b: 2 }), credentialHash({ b: 2, type: "oauth", a: 1 }));
});

const jwt = (claims: object) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;

test("identify: ChatGPT JWT distinguishes workspaces of the same user", async () => {
	const mk = (ws: string) => ({
		type: "oauth",
		access: jwt({ "https://api.openai.com/auth": { chatgpt_user_id: "u1", chatgpt_account_id: ws, chatgpt_plan_type: "team" }, "https://api.openai.com/profile": { email: "me@x.com" } }),
		accountId: ws,
	});
	const a = await identify("openai-codex", mk("ws-aaaaaaaaa"));
	const b = await identify("openai-codex", mk("ws-bbbbbbbbb"));
	assert.ok(a && b && a.key !== b.key);
	assert.match(a!.label, /me@x.com · team/);
});

test("identify: anthropic profile via fetch", async () => {
	const fakeFetch = async () =>
		new Response(JSON.stringify({ account: { uuid: "acc", email: "me@x.com" }, organization: { uuid: "org2", name: "Team B" } }), { status: 200 });
	const id = await identify("anthropic", { type: "oauth", access: "sk-ant-oat-test", refresh: "r", expires: 1 }, fakeFetch as any);
	assert.deepEqual(id, { key: "anthropic:acc:org2", label: "me@x.com · Team B" });
});

test("identify: api key", async () => {
	const id = await identify("openai", { type: "api_key", key: "sk-1234567890abcd" });
	assert.equal(id?.label, "API key …abcd");
});

test("modifyJson refuses to overwrite a corrupt file", async () => {
	const { writeFileSync } = await import("node:fs");
	const file = join(mkdtempSync(join(tmpdir(), "pia-")), "c.json");
	writeFileSync(file, "{ broken");
	await assert.rejects(modifyJson(file, {}, () => ({ next: {}, result: undefined })), /not valid JSON/);
	assert.equal(readFileSync(file, "utf-8"), "{ broken");
});

test("atomic write with backup", async () => {
	const file = join(mkdtempSync(join(tmpdir(), "pia-")), "s.json");
	await modifyJson(file, { v: 0 }, () => ({ next: { v: 1 }, result: undefined }), { atomic: true, backup: true });
	await modifyJson(file, { v: 0 }, () => ({ next: { v: 2 }, result: undefined }), { atomic: true, backup: true });
	assert.equal(JSON.parse(readFileSync(file, "utf-8")).v, 2);
	assert.equal(JSON.parse(readFileSync(file + ".bak", "utf-8")).v, 1);
});
