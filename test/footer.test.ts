import { test } from "node:test";
import assert from "node:assert/strict";
import { decorateLine, plainWidth } from "../src/footer-line.ts";

const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;

test("adds label next to provider, keeps width", () => {
	const line = dim("↑1k 12%/200k") + dim("                    (anthropic) claude-opus-4-5 • high");
	const out = decorateLine(line, "anthropic", "claude-opus-4-5", "seat-a");
	assert.match(out, /\(anthropic, seat-a\) claude-opus-4-5/);
	assert.equal(plainWidth(out), plainWidth(line));
});

test("inserts before model when provider is hidden", () => {
	const line = dim("12%/200k") + dim("            claude-opus-4-5");
	const out = decorateLine(line, "anthropic", "claude-opus-4-5", "seat-a");
	assert.match(out, /\(seat-a\) claude-opus-4-5/);
	assert.equal(plainWidth(out), plainWidth(line));
});

test("no room -> unchanged", () => {
	const line = dim("12%/200k") + dim("  (anthropic) claude");
	assert.equal(decorateLine(line, "anthropic", "claude", "seat-a"), line);
});
