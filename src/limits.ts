/**
 * Auto-switch policy: limit detection, reset-time parsing, candidate selection.
 */
import type { AutoSwitchConfig, AutoSwitchRule, Config } from "./config.ts";
import { providerAccounts, type Account, type StoreData } from "./store.ts";

export function ruleFor(config: Config, provider: string): AutoSwitchRule | undefined {
	const rules = config.autoSwitch.rules;
	return rules.find((r) => r.provider === provider) ?? rules.find((r) => r.provider === "*");
}

function matches(entry: string, account: Account): boolean {
	const e = entry.trim().toLowerCase();
	return e === "*" || e === account.id.toLowerCase() || e === account.label.toLowerCase();
}

export function inList(list: string[], account: Account): boolean {
	return list.some((e) => matches(e, account));
}

/** Allowed targets of a rule, in priority order. */
export function orderedTargets(store: StoreData, rule: AutoSwitchRule, provider: string): Account[] {
	const accounts = providerAccounts(store, provider);
	const out: Account[] = [];
	for (const entry of rule.to) {
		for (const a of accounts) if (matches(entry, a) && !out.includes(a)) out.push(a);
	}
	return out;
}

export function isAvailable(account: Account, now: number): boolean {
	return !account.cooldownUntil || account.cooldownUntil <= now;
}

/** Next account to switch to after `current` hit a limit, or undefined. */
export function pickNext(store: StoreData, config: Config, provider: string, current: Account, now = Date.now()): Account | undefined {
	const rule = ruleFor(config, provider);
	if (!rule || !inList(rule.from, current)) return undefined;
	const targets = orderedTargets(store, rule, provider).filter((a) => a.id !== current.id);
	// Start after the current account so several accounts rotate instead of ping-ponging.
	const idx = orderedTargets(store, rule, provider).findIndex((a) => a.id === current.id);
	const rotated = idx >= 0 ? [...targets.slice(idx), ...targets.slice(0, idx)] : targets;
	return rotated.find((a) => isAvailable(a, now));
}

/** With returnToPreferred: a higher-priority target that became available again. */
export function preferredReturn(store: StoreData, config: Config, provider: string, current: Account, now = Date.now()): Account | undefined {
	if (!config.autoSwitch.returnToPreferred) return undefined;
	const rule = ruleFor(config, provider);
	if (!rule || !inList(rule.from, current)) return undefined;
	const targets = orderedTargets(store, rule, provider);
	const idx = targets.findIndex((a) => a.id === current.id);
	const higher = idx >= 0 ? targets.slice(0, idx) : [];
	return higher.find((a) => isAvailable(a, now) && a.cooldownUntil !== undefined);
}

export function isLimitError(message: string, cfg: AutoSwitchConfig): boolean {
	const lower = message.toLowerCase();
	if (/context[_ ]?(length|window|overflow)|prompt is too long|maximum context/.test(lower)) return false;
	return cfg.errorPatterns.some((p) => {
		try {
			return new RegExp(p, "i").test(message);
		} catch {
			return lower.includes(p.toLowerCase());
		}
	});
}

function parseResetValue(value: string, now: number): number | undefined {
	const v = value.trim();
	if (!v) return undefined;
	const n = Number(v);
	if (Number.isFinite(n) && n > 0) {
		if (n > 1e12) return Math.max(0, n - now); // epoch ms
		if (n > 1e9) return Math.max(0, n * 1000 - now); // epoch s
		return n * 1000; // seconds
	}
	const date = Date.parse(v);
	return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

const RESET_HEADERS = [
	"retry-after-ms",
	"retry-after",
	"anthropic-ratelimit-unified-reset",
	"anthropic-ratelimit-unified-5h-reset",
	"anthropic-ratelimit-unified-7d-reset",
	"x-codex-primary-reset-after-seconds",
	"x-ratelimit-reset-requests",
	"x-ratelimit-reset-tokens",
	"x-ratelimit-reset",
	"ratelimit-reset",
];

export function resetMsFromHeaders(headers: Record<string, string> | Headers | undefined, now = Date.now()): number | undefined {
	if (!headers) return undefined;
	const lower: Record<string, string> = {};
	if (typeof (headers as Headers).forEach === "function" && typeof (headers as Headers).get === "function") {
		(headers as Headers).forEach((v, k) => (lower[k.toLowerCase()] = String(v)));
	} else {
		for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = String(v);
	}
	for (const name of RESET_HEADERS) {
		const value = lower[name];
		if (!value) continue;
		if (name === "retry-after-ms") {
			const ms = Number(value);
			if (Number.isFinite(ms) && ms > 0) return ms;
			continue;
		}
		const ms = parseResetValue(value, now);
		if (ms !== undefined) return ms;
	}
	return undefined;
}

export function resetMsFromMessage(message: string, now = Date.now()): number | undefined {
	const pipe = message.match(/\|(\d{10,13})(?:\D|$)/);
	if (pipe?.[1]) return parseResetValue(pipe[1], now);
	const retryIn = message.match(/(?:retry|try again|resets?)\s+in\s+(?:about\s+)?(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?|m|min|minutes?|h|hours?|d|days?)\b/i);
	if (retryIn) {
		const v = Number(retryIn[1]);
		const u = retryIn[2]!.toLowerCase();
		const mult = u === "ms" ? 1 : u.startsWith("s") ? 1e3 : u.startsWith("m") ? 6e4 : u.startsWith("h") ? 36e5 : 864e5;
		return v * mult;
	}
	const resetsAt = message.match(/resets?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T[^\s,;"']+)/i);
	if (resetsAt?.[1]) return parseResetValue(resetsAt[1], now);
	const secs = message.match(/"resets_in_seconds"\s*:\s*(\d+)/);
	if (secs?.[1]) return Number(secs[1]) * 1000;
	return undefined;
}

export function formatDuration(ms: number): string {
	const m = Math.round(ms / 60_000);
	if (m < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 48) return `${h}h${m % 60 ? ` ${m % 60}m` : ""}`;
	return `${Math.round(h / 24)}d`;
}
