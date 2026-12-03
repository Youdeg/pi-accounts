/**
 * User configuration: <agentDir>/pi-accounts/config.json (no secrets, hand-editable).
 */

export type OnLogin = "ask" | "add" | "replace" | "ignore";

export interface AutoSwitchRule {
	/** Provider id (e.g. "anthropic", "openai-codex") or "*" for any provider. */
	provider: string;
	/** Accounts (labels or ids) that may be switched AWAY from on a limit. "*" = any. */
	from: string[];
	/** Accounts (labels or ids) that may be switched TO, in priority order. "*" = any (store order). */
	to: string[];
}

export interface AutoSwitchConfig {
	enabled: boolean;
	/** After switching because a request failed, ask the model to continue automatically. */
	resume: boolean;
	/** Max automatic resumes in a row without a successful response (loop guard). */
	maxResumes: number;
	/** Cooldown for a limited account when the provider gives no reset time. */
	defaultCooldownMinutes: number;
	/** HTTP statuses that count as "limit hit". */
	statuses: number[];
	/** Case-insensitive regexes matched against provider error messages. */
	errorPatterns: string[];
	/** When a higher-priority account's cooldown expires, switch back to it before the next request. */
	returnToPreferred: boolean;
	rules: AutoSwitchRule[];
}

export interface Config {
	/** What to do when a /login produces an account that is not saved yet. */
	onLogin: OnLogin;
	/** Show the active account in the footer. */
	showStatus: boolean;
	/** "model": next to the provider/model in the footer, e.g. "(anthropic, seat-a) claude-opus-4-5"; "statusLine": extension status line. */
	statusPlacement: "model" | "statusLine";
	autoSwitch: AutoSwitchConfig;
}

export const DEFAULT_ERROR_PATTERNS = [
	"usage[ _]limit",
	"rate[ _]?limit",
	"too many requests",
	"quota",
	"limit reached",
	"limit exceeded",
	"\\b429\\b",
];

export function defaultConfig(): Config {
	return {
		onLogin: "ask",
		showStatus: true,
		statusPlacement: "model",
		autoSwitch: {
			enabled: false,
			resume: true,
			maxResumes: 3,
			defaultCooldownMinutes: 60,
			statuses: [429],
			errorPatterns: [...DEFAULT_ERROR_PATTERNS],
			returnToPreferred: false,
			rules: [],
		},
	};
}

export function normalizeConfig(raw: any): Config {
	const d = defaultConfig();
	const a = raw?.autoSwitch ?? {};
	const onLogin: OnLogin = ["ask", "add", "replace", "ignore"].includes(raw?.onLogin) ? raw.onLogin : d.onLogin;
	const list = (v: unknown, fallback: string[]): string[] =>
		Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : fallback;
	return {
		onLogin,
		showStatus: typeof raw?.showStatus === "boolean" ? raw.showStatus : d.showStatus,
		statusPlacement: raw?.statusPlacement === "statusLine" ? "statusLine" : d.statusPlacement,
		autoSwitch: {
			enabled: typeof a.enabled === "boolean" ? a.enabled : d.autoSwitch.enabled,
			resume: typeof a.resume === "boolean" ? a.resume : d.autoSwitch.resume,
			maxResumes: Number.isFinite(a.maxResumes) ? Math.max(0, a.maxResumes) : d.autoSwitch.maxResumes,
			defaultCooldownMinutes: Number.isFinite(a.defaultCooldownMinutes)
				? Math.max(0, a.defaultCooldownMinutes)
				: d.autoSwitch.defaultCooldownMinutes,
			statuses: Array.isArray(a.statuses) ? a.statuses.filter((x: unknown) => Number.isInteger(x)) : d.autoSwitch.statuses,
			errorPatterns: list(a.errorPatterns, d.autoSwitch.errorPatterns),
			returnToPreferred: typeof a.returnToPreferred === "boolean" ? a.returnToPreferred : d.autoSwitch.returnToPreferred,
			rules: Array.isArray(a.rules)
				? a.rules
						.filter((r: any) => r && typeof r.provider === "string")
						.map((r: any) => ({ provider: r.provider, from: list(r.from, ["*"]), to: list(r.to, ["*"]) }))
				: [],
		},
	};
}
