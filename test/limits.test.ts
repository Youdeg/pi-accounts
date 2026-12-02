import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeConfig } from "../src/config.ts";
import { isLimitError, pickNext, preferredReturn, resetMsFromHeaders, resetMsFromMessage } from "../src/limits.ts";
import { createAccount, emptyStore } from "../src/store.ts";

const now = 1_800_000_000_000;
function setup(rule: object, extra: object = {}) {
	const store = emptyStore();
	const a = createAccount(store, "p", "a", { type: "api_key", key: "1" }, undefined, now);
	const b = createAccount(store, "p", "b", { type: "api_key", key: "2" }, undefined, now);
	const c = createAccount(store, "p", "c", { type: "api_key", key: "3" }, undefined, now);
	const config = normalizeConfig({ autoSwitch: { enabled: true, rules: [{ provider: "p", ...rule }], ...extra } });
	return { store, a, b, c, config };
}

test("rotates through targets in priority order", () => {
	const { store, a, b, c, config } = setup({ from: ["*"], to: ["a", "b", "c"] });
	assert.equal(pickNext(store, config, "p", a, now)?.id, b.id);
	assert.equal(pickNext(store, config, "p", b, now)?.id, c.id);
	assert.equal(pickNext(store, config, "p", c, now)?.id, a.id);
});

test("respects from list and cooldowns", () => {
	const { store, a, b, c, config } = setup({ from: ["a"], to: ["b", "c"] });
	assert.equal(pickNext(store, config, "p", b, now), undefined, "b is not in from");
	b.cooldownUntil = now + 1000;
	assert.equal(pickNext(store, config, "p", a, now)?.id, c.id);
	c.cooldownUntil = now + 1000;
	assert.equal(pickNext(store, config, "p", a, now), undefined);
});

test("accounts outside `to` are never targets", () => {
	const { store, a, config } = setup({ from: ["*"], to: ["a"] });
	assert.equal(pickNext(store, config, "p", a, now), undefined);
});

test("no rule -> no switch", () => {
	const { store, a } = setup({ from: ["*"], to: ["*"] });
	assert.equal(pickNext(store, normalizeConfig({}), "p", a, now), undefined);
});

test("returnToPreferred", () => {
	const { store, a, b, config } = setup({ from: ["*"], to: ["a", "b"] }, { returnToPreferred: true });
	a.cooldownUntil = now - 1;
	assert.equal(preferredReturn(store, config, "p", b, now)?.id, a.id);
	a.cooldownUntil = now + 10;
	assert.equal(preferredReturn(store, config, "p", b, now), undefined);
});

test("limit error detection", () => {
	const cfg = normalizeConfig({}).autoSwitch;
	assert.ok(isLimitError("Claude AI usage limit reached|1750359600", cfg));
	assert.ok(isLimitError('429 {"type":"error","error":{"type":"rate_limit_error"}}', cfg));
	assert.ok(isLimitError("You've hit your usage limit. Try again in 3 hours", cfg));
	assert.ok(!isLimitError("prompt is too long: context length exceeded 429", cfg));
	assert.ok(!isLimitError("Internal server error", cfg));
});

test("reset parsing", () => {
	assert.equal(resetMsFromHeaders({ "Retry-After": "120" }, now), 120_000);
	assert.equal(resetMsFromHeaders({ "anthropic-ratelimit-unified-reset": String(now / 1000 + 600) }, now), 600_000);
	assert.equal(resetMsFromMessage("usage limit reached|" + (now / 1000 + 60), now), 60_000);
	assert.equal(resetMsFromMessage("Try again in 3 hours", now), 3 * 3600_000);
	assert.equal(resetMsFromMessage("nothing here", now), undefined);
});
