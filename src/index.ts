/**
 * pi-accounts — keep several logins per provider and switch between them.
 *
 * Works for any provider stored in auth.json (OAuth subscriptions/seats and API keys).
 * Switching is global: the chosen account's credential is written into auth.json,
 * which every running Pi picks up on its next request.
 */
import { appendFileSync, existsSync, mkdirSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { classifyChange, looksLikeRefresh } from "./classify.ts";
import { defaultConfig, normalizeConfig, type AutoSwitchRule, type Config } from "./config.ts";
import { credentialHash, modifyJson, readJson, readJsonStrict, type AuthData, type Credential } from "./files.ts";
import { installFooterLabel, uninstallFooterLabel } from "./footer.ts";
import { identify, type Identity } from "./identity.ts";
import {
	formatDuration,
	inList,
	isAvailable,
	isLimitError,
	orderedTargets,
	pickNext,
	preferredReturn,
	resetMsFromHeaders,
	resetMsFromMessage,
	ruleFor,
} from "./limits.ts";
import {
	activeAccount,
	createAccount,
	emptyStore,
	findByHash,
	findByIdentity,
	normalizeStore,
	providerAccounts,
	resolveAccount,
	uniqueLabel,
	updateCredential,
	type Account,
	type StoreData,
} from "./store.ts";

const STATUS_KEY = "pi-accounts";
/** Never cool an account down for less than this (avoids ping-pong on "retry-after: 0"). */
const MIN_COOLDOWN_MS = 60_000;
const SUBCOMMANDS = ["list", "use", "add", "rename", "remove", "auto", "cooldown", "config", "help"];

export default function piAccounts(pi: ExtensionAPI) {
	const agentDir = getAgentDir();
	const authPath = join(agentDir, "auth.json");
	const dataDir = join(agentDir, "pi-accounts");
	const storePath = join(dataDir, "store.json");
	const configPath = join(dataDir, "config.json");

	/** Last auth.json content this process has processed, per provider. */
	const snapshot = new Map<string, Credential | undefined>();
	/** provider -> account id that was active when the latest request was sent. */
	const requestAccount = new Map<string, string>();
	let ctxRef: ExtensionContext | undefined;
	let queue: Promise<void> = Promise.resolve();
	let watching = false;
	let lastErrorWasLimit = false;
	let switchedSinceError = false;
	let resumeCount = 0;
	const noTargetWarned = new Map<string, number>();

	// ---------------------------------------------------------------- io helpers

	function ensureDataDir() {
		if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true, mode: 0o700 });
	}

	function loadConfig(): Config {
		ensureDataDir();
		if (!existsSync(configPath)) {
			writeFileSync(configPath, JSON.stringify(defaultConfig(), null, 2), "utf-8");
		}
		return normalizeConfig(readJson(configPath, {}));
	}

	function saveConfig(config: Config) {
		ensureDataDir();
		writeFileSync(configPath, JSON.stringify(config, null, 2), "utf-8");
	}

	function readStore(): StoreData {
		return normalizeStore(readJson(storePath, emptyStore()));
	}


	/** Mutate the store under lock. Return `save: false` to skip writing. */
	/** Strict read: undefined when auth.json is mid-write / corrupt (caller should retry). */
	function readAuthStrict(): AuthData | undefined {
		try {
			return readJsonStrict<AuthData>(authPath, {});
		} catch {
			return undefined;
		}
	}

	/** Mutate the store under lock. Return `save: false` to skip writing. Lock order: store, then auth. */
	async function withStore<R>(fn: (store: StoreData) => Promise<{ result: R; save?: boolean }> | { result: R; save?: boolean }): Promise<R> {
		ensureDataDir();
		return modifyJson<StoreData, R>(
			storePath,
			emptyStore(),
			async (raw) => {
				const store = normalizeStore(raw);
				const { result, save = true } = await fn(store);
				return { next: save ? store : undefined, result };
			},
			{ atomic: true, backup: true },
		);
	}

	function enqueue(task: () => Promise<void>): Promise<void> {
		const run = queue.then(task).catch((error) => notify(`pi-accounts: ${error instanceof Error ? error.message : String(error)}`, "error"));
		queue = run;
		return run;
	}

	/** Set PI_ACCOUNTS_DEBUG=1 to log decisions (never credentials) to <agentDir>/pi-accounts/debug.log. */
	function debug(message: string) {
		if (!process.env.PI_ACCOUNTS_DEBUG) return;
		try {
			ensureDataDir();
			appendFileSync(join(dataDir, "debug.log"), `${new Date().toISOString()} ${message}\n`);
		} catch {
			// ignore
		}
	}

	function notify(message: string, type: "info" | "warning" | "error" = "info") {
		try {
			ctxRef?.ui.notify(message, type);
		} catch {
			// context may be stale after session replacement
		}
	}

	function currentProvider(ctx?: ExtensionContext): string | undefined {
		return (ctx ?? ctxRef)?.model?.provider;
	}

	function shortLabel(identity: Identity | undefined, provider: string, store: StoreData): string {
		const base = identity?.label.split(" · ").slice(0, 2).join(" · ") || `${provider} ${providerAccounts(store, provider).length + 1}`;
		return uniqueLabel(store, provider, base);
	}

	function describe(account: Account, store: StoreData, now = Date.now()): string {
		const active = store.active[account.provider] === account.id ? "●" : "○";
		const extra: string[] = [];
		if (account.identityLabel && account.identityLabel !== account.label) extra.push(account.identityLabel);
		if (account.cooldownUntil && account.cooldownUntil > now) extra.push(`limited, ~${formatDuration(account.cooldownUntil - now)} left`);
		return `${active} ${account.provider} / ${account.label}${extra.length ? `  — ${extra.join(", ")}` : ""}`;
	}

	// ---------------------------------------------------------------- status line

	/** provider -> label shown in the footer (read on every footer render, so kept in memory). */
	const footerLabels = new Map<string, string>();

	function refreshStatus(ctx?: ExtensionContext) {
		const c = ctx ?? ctxRef;
		if (!c?.hasUI) return;
		try {
			const config = loadConfig();
			const store = readStore();
			footerLabels.clear();
			if (config.showStatus) {
				for (const provider of new Set(store.accounts.map((a) => a.provider))) {
					const active = activeAccount(store, provider);
					footerLabels.set(provider, active ? active.label : "unsaved");
				}
			}
			const provider = currentProvider(c);
			const label = provider ? footerLabels.get(provider) : undefined;
			const inFooter = config.statusPlacement === "model" && installFooterLabel((p) => footerLabels.get(p));
			if (!label || inFooter) {
				// setStatus also triggers a re-render of the footer with the new label.
				c.ui.setStatus(STATUS_KEY, undefined);
				return;
			}
			c.ui.setStatus(STATUS_KEY, c.ui.theme.fg("dim", `acct: ${label}`));
		} catch {
			// ignore
		}
	}

	// ---------------------------------------------------------------- switching

	/**
	 * Save the live auth.json tokens of the outgoing account, then write the target's credential.
	 * The read of the outgoing tokens and the write happen under one auth.json lock, so a
	 * concurrent OAuth refresh (rotated refresh token) can never be lost.
	 */
	async function switchTo(accountId: string): Promise<Account | undefined> {
		const pre = readStore().accounts.find((a) => a.id === accountId);
		if (!pre) return undefined;
		const provider = pre.provider;
		// Network identity lookup happens before taking any lock.
		const preCurrent = readAuthStrict()?.[provider];
		const preIdentity = await identify(provider, preCurrent);
		const result = await withStore(async (store) => {
			const target = store.accounts.find((a) => a.id === accountId);
			if (!target) return { result: undefined, save: false };
			const active = activeAccount(store, provider);
			await modifyJson<AuthData, void>(authPath, {}, (data) => {
				const current = data[provider];
				if (current && active && active.id !== target.id && !findByHash(store, provider, credentialHash(current))) {
					const sameAsPre = credentialHash(current) === credentialHash(preCurrent);
					const id = sameAsPre ? preIdentity : undefined;
					const belongs = id
						? !active.identity || id.key === active.identity
						: // Unknown identity: only accept an obvious refresh of the active account's tokens.
							looksLikeRefresh(active.credential, current, Date.now()) ||
							(!sameAsPre && credentialHash(preCurrent) === credentialHash(active.credential));
					if (belongs) updateCredential(active, current, id);
				}
				data[provider] = target.credential;
				snapshot.set(provider, target.credential);
				return { next: data, result: undefined };
			});
			store.active[provider] = target.id;
			return { result: target };
		});
		refreshStatus();
		return result;
	}

	// ---------------------------------------------------------------- login detection

	async function handleProviderChange(provider: string, oldCred: Credential | undefined, newCred: Credential | undefined) {
		const [oldIdentity, newIdentity] = await Promise.all([identify(provider, oldCred), identify(provider, newCred)]);
		const config = loadConfig();
		// A headless Pi (print/RPC without UI) must not "steal" the question from an interactive one.
		const canDecide = config.onLogin !== "ask" || !!ctxRef?.hasUI;
		const outcome = await withStore((store) => {
			const kind = classifyChange({
				provider,
				store,
				oldCredential: oldCred,
				newCredential: newCred,
				oldIdentity: oldIdentity?.key,
				newIdentity: newIdentity?.key,
			});
			debug(`auth change ${provider}: ${JSON.stringify(kind)}`);
			switch (kind.kind) {
				case "unchanged":
				case "refresh":
					return { result: { kind: kind.kind } as const, save: false };
				case "logout":
					if (!store.active[provider]) return { result: { kind: "logout" } as const, save: false };
					delete store.active[provider];
					return { result: { kind: "logout" } as const };
				case "known": {
					const account = store.accounts.find((a) => a.id === kind.accountId)!;
					updateCredential(account, newCred!, newIdentity);
					store.active[provider] = account.id;
					return { result: { kind: "known" } as const };
				}
				case "new": {
					// auth.json no longer holds the previously active account: never attribute
					// limits or refreshes of the new login to it while the user decides.
					const previousActiveId = store.active[provider];
					delete store.active[provider];
					const hash = credentialHash(newCred)!;
					if (!canDecide || store.claims[provider] === hash) {
						return { result: { kind: "deferred", previousActiveId } as const };
					}
					store.claims[provider] = hash;
					return { result: { kind: "new", previousActiveId } as const };
				}
			}
		});
		if (outcome.kind === "new") {
			try {
				await handleNewLogin(provider, newCred!, newIdentity, oldCred, oldIdentity, outcome.previousActiveId);
			} catch (error) {
				// Release the claim so another (or a later) prompt can handle it.
				await withStore((s) => {
					if (s.claims[provider] === credentialHash(newCred)) delete s.claims[provider];
					return { result: undefined };
				}).catch(() => undefined);
				throw error;
			}
		}
		refreshStatus();
	}

	async function handleNewLogin(
		provider: string,
		credential: Credential,
		identity: Identity | undefined,
		oldCred: Credential | undefined,
		oldIdentity: Identity | undefined,
		previousActiveId: string | undefined,
	) {
		const config = loadConfig();
		const ctx = ctxRef;
		const hasUI = !!ctx?.hasUI;
		const snapshotStore = readStore();
		const previous = previousActiveId ? snapshotStore.accounts.find((a) => a.id === previousActiveId) : undefined;
		const who = identity?.label ?? "unknown account";

		let action: "add" | "replace" | "ignore" = config.onLogin === "ask" ? "add" : config.onLogin;
		if (config.onLogin === "ask" && hasUI) {
			const optAdd = "Add as a new account (keep the others)";
			const optReplace = previous ? `Replace saved account "${previous.label}"` : undefined;
			const optIgnore = "Don't save, just use it";
			const options = [optAdd, ...(optReplace ? [optReplace] : []), optIgnore];
			const choice = await ctx!.ui.select(`pi-accounts: new ${provider} login — ${who}`, options);
			action = choice === optAdd ? "add" : choice !== undefined && choice === optReplace ? "replace" : "ignore";
		}
		if (action === "replace" && !previous) action = "add";

		// The previous login may have never been saved (first time using pi-accounts). Offer to keep it.
		let keepPrevious = false;
		if (action === "add" && oldCred && credentialHash(oldCred) !== credentialHash(credential)) {
			const oldKnown =
				findByHash(snapshotStore, provider, credentialHash(oldCred)) || findByIdentity(snapshotStore, provider, oldIdentity?.key);
			const sameAccount = !!identity && !!oldIdentity && identity.key === oldIdentity.key;
			if (!oldKnown && !sameAccount) {
				keepPrevious = hasUI
					? await ctx!.ui.confirm(
							"pi-accounts",
							`Also save the previous ${provider} login (${oldIdentity?.label ?? "unknown account"}) so you can switch back to it?`,
						)
					: true;
			}
		}

		let label: string | undefined;
		if (action === "add" && hasUI) {
			const suggestion = shortLabel(identity, provider, snapshotStore);
			const typed = await ctx!.ui.input(`Name for this ${provider} account`, suggestion);
			label = typed?.trim() || suggestion;
		}

		let previousLabel: string | undefined;
		if (keepPrevious && hasUI) {
			const suggestion = shortLabel(oldIdentity, provider, snapshotStore);
			const typed = await ctx!.ui.input(`Name for the previous ${provider} account`, suggestion);
			previousLabel = typed?.trim() || suggestion;
		}

		const message = await withStore((store) => {
			// Only act if auth.json still holds this login (the user may have switched meanwhile).
			const live = readAuthStrict()?.[provider];
			const stillLive = credentialHash(live) === credentialHash(credential);
			if (keepPrevious && oldCred) {
				createAccount(store, provider, previousLabel ?? shortLabel(oldIdentity, provider, store), oldCred, oldIdentity);
			}
			if (action === "add") {
				const account = createAccount(store, provider, label ?? shortLabel(identity, provider, store), credential, identity);
				if (stillLive) store.active[provider] = account.id;
				return { result: `Saved ${provider} account "${account.label}"${stillLive ? " and made it active" : ""}.` };
			}
			if (action === "replace") {
				const target = store.accounts.find((a) => a.id === previousActiveId);
				if (target) {
					updateCredential(target, credential, identity);
					if (!identity) {
						target.identity = undefined;
						target.identityLabel = undefined;
					}
					if (stillLive) store.active[provider] = target.id;
					return { result: `Replaced saved account "${target.label}" with the new login.` };
				}
			}
			return { result: `New ${provider} login is in use but not saved. Use /account add to save it later.` };
		});
		notify(message);
	}

	let retryTimer: ReturnType<typeof setTimeout> | undefined;

	async function processAuthChange() {
		const auth = readAuthStrict();
		if (!auth) {
			// Caught auth.json mid-write; look again shortly instead of seeing a fake logout.
			if (!retryTimer) retryTimer = setTimeout(() => ((retryTimer = undefined), void enqueue(processAuthChange)), 300);
			return;
		}
		const providers = new Set([...snapshot.keys(), ...Object.keys(auth)]);
		for (const provider of providers) {
			const oldCred = snapshot.get(provider);
			const newCred = auth[provider];
			if (credentialHash(oldCred) === credentialHash(newCred)) continue;
			snapshot.set(provider, newCred);
			await handleProviderChange(provider, oldCred, newCred);
		}
	}

	/** Startup: sync tokens refreshed while we were not watching, without prompting for untracked logins. */
	async function reconcile() {
		const auth = readAuthStrict() ?? {};
		const store = readStore();
		for (const [provider, cred] of Object.entries(auth)) snapshot.set(provider, cred);
		const providers = new Set(store.accounts.map((a) => a.provider));
		for (const provider of providers) {
			const cred = auth[provider];
			const active = activeAccount(store, provider);
			if (active) {
				await handleProviderChange(provider, active.credential, cred);
				continue;
			}
			if (!cred) continue;
			const byHash = findByHash(store, provider, credentialHash(cred));
			const id = byHash ? undefined : await identify(provider, cred);
			const match = byHash ?? findByIdentity(store, provider, id?.key);
			if (match) {
				await withStore((s) => {
					const acc = s.accounts.find((a) => a.id === match.id);
					if (!acc) return { result: undefined, save: false };
					updateCredential(acc, cred, id);
					s.active[provider] = acc.id;
					return { result: undefined };
				});
			}
		}
		refreshStatus();
	}

	const onAuthFileChange = (curr: { mtimeMs: number; size: number }, prev: { mtimeMs: number; size: number }) => {
		if (curr.mtimeMs !== prev.mtimeMs || curr.size !== prev.size) void enqueue(processAuthChange);
	};

	function startWatching() {
		if (watching) return;
		watching = true;
		watchFile(authPath, { interval: 1000, persistent: false }, onAuthFileChange);
	}

	function stopWatching() {
		if (!watching) return;
		watching = false;
		unwatchFile(authPath, onAuthFileChange);
	}

	// ---------------------------------------------------------------- auto-switch

	/** `limitedId` must be captured when the event fires (the account that served the failed request). */
	async function onLimit(provider: string | undefined, limitedId: string | undefined, reason: string, resetMs: number | undefined) {
		if (!provider) return;
		const config = loadConfig();
		if (!config.autoSwitch.enabled) return;
		debug(`limit ${provider} account=${limitedId} reset=${resetMs} reason=${reason.slice(0, 200)}`);
		const now = Date.now();
		const outcome = await withStore((store) => {
			const active = activeAccount(store, provider);
			const limited = store.accounts.find((a) => a.id === (limitedId ?? active?.id));
			if (!limited || !active) return { result: undefined, save: false };
			// One failure often fires twice (HTTP status + error message): handle it once.
			const duplicate = limited.limitedAt !== undefined && now - limited.limitedAt < 30_000;
			const cooldownMs = Math.max(MIN_COOLDOWN_MS, resetMs ?? config.autoSwitch.defaultCooldownMinutes * 60_000);
			const fresh = !limited.cooldownUntil || limited.cooldownUntil <= now;
			limited.cooldownUntil = Math.max(limited.cooldownUntil ?? 0, now + cooldownMs);
			limited.limitedAt = now;
			if (duplicate) return { result: undefined };
			limited.cooldownReason = reason.slice(0, 300);
			// Failure belongs to an account that is no longer active (already switched): just record it.
			if (limited.id !== active.id) return { result: undefined };
			const next = pickNext(store, config, provider, limited, now);
			return { result: { limited, next, fresh } };
		});
		if (!outcome) return;
		const { limited, next } = outcome;
		const left = formatDuration(Math.max(0, (limited.cooldownUntil ?? now) - now));
		if (next) {
			await switchTo(next.id);
			switchedSinceError = true;
			notify(`pi-accounts: limit on "${limited.label}" (~${left}) → switched ${provider} to "${next.label}".`, "warning");
			return;
		}
		const rule = ruleFor(config, provider);
		if (rule && inList(rule.from, limited) && (noTargetWarned.get(limited.id) ?? 0) < now - 60_000) {
			noTargetWarned.set(limited.id, now);
			notify(`pi-accounts: limit on "${limited.label}" (~${left}); no other ${provider} account is available to switch to.`, "warning");
		}
	}

	async function maybeReturnToPreferred(ctx: ExtensionContext) {
		const provider = currentProvider(ctx);
		if (!provider) return;
		const config = loadConfig();
		if (!config.autoSwitch.enabled || !config.autoSwitch.returnToPreferred) return;
		const store = readStore();
		const active = activeAccount(store, provider);
		if (!active) return;
		const back = preferredReturn(store, config, provider, active);
		if (!back) return;
		await withStore((s) => {
			const acc = s.accounts.find((a) => a.id === back.id);
			if (acc) {
				acc.cooldownUntil = undefined;
				acc.cooldownReason = undefined;
			}
			return { result: undefined };
		});
		await switchTo(back.id);
		notify(`pi-accounts: "${back.label}" is available again → switched ${provider} back to it.`);
	}

	// ---------------------------------------------------------------- events

	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
		await enqueue(reconcile);
		startWatching();
		refreshStatus(ctx);
	});

	pi.on("session_shutdown", async () => {
		stopWatching();
		uninstallFooterLabel();
		await queue.catch(() => undefined);
	});

	pi.on("model_select", async (_event, ctx) => {
		ctxRef = ctx;
		refreshStatus(ctx);
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		ctxRef = ctx;
		await queue.catch(() => undefined);
		await maybeReturnToPreferred(ctx).catch(() => undefined);
	});

	pi.on("before_provider_request", (_event, ctx) => {
		const provider = currentProvider(ctx);
		if (!provider) return;
		// Attribute by the credential actually in auth.json (store.active may lag another process's switch).
		const store = readStore();
		const live = readAuthStrict()?.[provider];
		const id = (live ? findByHash(store, provider, credentialHash(live))?.id : undefined) ?? store.active[provider];
		if (id) requestAccount.set(provider, id);
		else requestAccount.delete(provider);
	});

	pi.on("after_provider_response", async (event, ctx) => {
		debug(`response ${event.status}`);
		const config = loadConfig();
		if (!config.autoSwitch.enabled || !config.autoSwitch.statuses.includes(event.status)) return;
		const provider = currentProvider(ctx);
		const limitedId = provider ? requestAccount.get(provider) : undefined;
		await enqueue(() => onLimit(provider, limitedId, `HTTP ${event.status}`, resetMsFromHeaders(event.headers)));
	});

	pi.on("message_end", async (event, ctx) => {
		const message = event.message as any;
		if (message?.role !== "assistant") return;
		if (message.stopReason !== "error") {
			lastErrorWasLimit = false;
			switchedSinceError = false;
			resumeCount = 0;
			return;
		}
		const text = String(message.errorMessage ?? "");
		const config = loadConfig();
		if (!config.autoSwitch.enabled || !isLimitError(text, config.autoSwitch)) {
			lastErrorWasLimit = false;
			return;
		}
		lastErrorWasLimit = true;
		const provider = message.provider ?? currentProvider(ctx);
		const limitedId = provider ? requestAccount.get(provider) : undefined;
		await enqueue(() => onLimit(provider, limitedId, text, resetMsFromMessage(text)));
	});

	pi.on("agent_settled", async (event, ctx) => {
		ctxRef = ctx;
		if (event.aborted || !lastErrorWasLimit || !switchedSinceError) return;
		const config = loadConfig();
		switchedSinceError = false;
		lastErrorWasLimit = false;
		if (!config.autoSwitch.resume || resumeCount >= config.autoSwitch.maxResumes) return;
		resumeCount++;
		pi.sendMessage(
			{
				customType: "pi-accounts",
				content: "[pi-accounts] The previous request hit a usage limit, so Pi switched to another account. Continue exactly where you left off.",
				display: true,
			},
			{ triggerTurn: true },
		);
	});

	// ---------------------------------------------------------------- commands

	function tokenize(args: string): string[] {
		const out: string[] = [];
		const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
		let m: RegExpExecArray | null;
		while ((m = re.exec(args))) out.push(m[1] ?? m[2] ?? m[3]!);
		return out;
	}

	function quote(label: string): string {
		return /\s/.test(label) ? `"${label}"` : label;
	}

	async function cmdPick(ctx: ExtensionContext) {
		const store = readStore();
		if (store.accounts.length === 0) {
			ctx.ui.notify("No saved accounts yet. Run /login (pi-accounts will offer to save it) or /account add.", "info");
			return;
		}
		const provider = currentProvider(ctx);
		const sorted = [...store.accounts].sort((a, b) => Number(b.provider === provider) - Number(a.provider === provider) || a.provider.localeCompare(b.provider));
		const options = sorted.map((a) => describe(a, store));
		const choice = await ctx.ui.select("Switch account", options);
		if (!choice) return;
		const account = sorted[options.indexOf(choice)];
		if (account) await cmdUse(ctx, account.id);
	}

	async function cmdUse(ctx: ExtensionContext, query: string) {
		const account = resolveAccount(readStore(), query, currentProvider(ctx));
		if (!account) {
			ctx.ui.notify(`No account "${query}". See /account list.`, "error");
			return;
		}
		let switched: Account | undefined;
		await enqueue(async () => {
			switched = await switchTo(account.id);
		});
		if (switched) ctx.ui.notify(`${switched.provider} → "${switched.label}"${switched.identityLabel ? ` (${switched.identityLabel})` : ""}`, "info");
	}

	function cmdList(ctx: ExtensionContext) {
		const store = readStore();
		if (store.accounts.length === 0) {
			ctx.ui.notify("No saved accounts.", "info");
			return;
		}
		const now = Date.now();
		ctx.ui.notify(store.accounts.map((a) => describe(a, store, now)).join("\n"), "info");
	}

	async function cmdAdd(ctx: ExtensionContext, rest: string[]) {
		const auth = readAuthStrict() ?? {};
		const providers = Object.keys(auth);
		if (providers.length === 0) {
			ctx.ui.notify("auth.json has no credentials. Run /login first.", "error");
			return;
		}
		let provider = currentProvider(ctx);
		let labelArg = rest.join(" ").trim();
		const prefixed = labelArg.match(/^([\w.-]+)[/:](.+)$/);
		if (prefixed && auth[prefixed[1]!]) {
			provider = prefixed[1]!;
			labelArg = prefixed[2]!.trim();
		}
		if (!provider || !auth[provider] || (!prefixed && providers.length > 1 && ctx.hasUI && !labelArg)) {
			const ordered = [...providers].sort((a, b) => Number(b === provider) - Number(a === provider));
			const choice = ctx.hasUI ? await ctx.ui.select("Save the current login of which provider?", ordered) : ordered[0];
			if (!choice) return;
			provider = choice;
		}
		const credential = auth[provider]!;
		const identity = await identify(provider, credential);
		const store = readStore();
		const existing = findByHash(store, provider, credentialHash(credential)) ?? findByIdentity(store, provider, identity?.key);
		if (existing) {
			ctx.ui.notify(`This ${provider} login is already saved as "${existing.label}".`, "info");
			return;
		}
		let label = labelArg;
		if (!label) {
			const suggestion = shortLabel(identity, provider, store);
			label = (ctx.hasUI ? (await ctx.ui.input(`Name for this ${provider} account`, suggestion))?.trim() : "") || suggestion;
		}
		const saved = await withStore((s) => {
			const account = createAccount(s, provider!, label, credential, identity);
			s.active[provider!] = account.id;
			s.claims[provider!] = credentialHash(credential)!;
			return { result: account };
		});
		ctx.ui.notify(`Saved ${provider} account "${saved.label}"${identity ? ` (${identity.label})` : ""}.`, "info");
		refreshStatus(ctx);
	}

	async function cmdRename(ctx: ExtensionContext, rest: string[]) {
		const [query, ...labelParts] = rest;
		const store = readStore();
		const account = query ? resolveAccount(store, query, currentProvider(ctx)) : undefined;
		if (!account) {
			ctx.ui.notify("Usage: /account rename <account> <new name>", "error");
			return;
		}
		let label = labelParts.join(" ").trim();
		if (!label && ctx.hasUI) label = (await ctx.ui.input(`New name for "${account.label}"`, account.label))?.trim() ?? "";
		if (!label) return;
		const oldLabel = account.label;
		const newLabel = await withStore((s) => {
			const acc = s.accounts.find((a) => a.id === account.id);
			if (!acc) return { result: undefined, save: false };
			acc.label = uniqueLabel(s, acc.provider, label, acc.id);
			return { result: acc.label };
		});
		if (!newLabel) return;
		const config = loadConfig();
		let touched = false;
		for (const rule of config.autoSwitch.rules) {
			if (rule.provider !== account.provider && rule.provider !== "*") continue;
			for (const list of [rule.from, rule.to]) {
				for (let i = 0; i < list.length; i++) {
					if (list[i]!.toLowerCase() === oldLabel.toLowerCase()) {
						list[i] = newLabel;
						touched = true;
					}
				}
			}
		}
		if (touched) saveConfig(config);
		ctx.ui.notify(`Renamed "${oldLabel}" → "${newLabel}".`, "info");
		refreshStatus(ctx);
	}

	async function cmdRemove(ctx: ExtensionContext, rest: string[]) {
		const store = readStore();
		const account = rest[0] ? resolveAccount(store, rest.join(" "), currentProvider(ctx)) : undefined;
		if (!account) {
			ctx.ui.notify("Usage: /account remove <account>", "error");
			return;
		}
		if (ctx.hasUI && !(await ctx.ui.confirm("pi-accounts", `Forget ${account.provider} account "${account.label}"? (auth.json is not changed)`))) return;
		await withStore((s) => {
			s.accounts = s.accounts.filter((a) => a.id !== account.id);
			if (s.active[account.provider] === account.id) delete s.active[account.provider];
			return { result: undefined };
		});
		ctx.ui.notify(`Removed "${account.label}".`, "info");
		refreshStatus(ctx);
	}

	async function cmdCooldown(ctx: ExtensionContext, rest: string[]) {
		const store = readStore();
		const now = Date.now();
		if (rest[0] === "clear") {
			const target = rest[1] ? resolveAccount(store, rest.slice(1).join(" "), currentProvider(ctx)) : undefined;
			await withStore((s) => {
				for (const a of s.accounts) {
					if (!target || a.id === target.id) {
						a.cooldownUntil = undefined;
						a.cooldownReason = undefined;
					}
				}
				return { result: undefined };
			});
			ctx.ui.notify(target ? `Cleared cooldown of "${target.label}".` : "Cleared all cooldowns.", "info");
			return;
		}
		const limited = store.accounts.filter((a) => !isAvailable(a, now));
		ctx.ui.notify(
			limited.length
				? limited.map((a) => `${a.provider} / ${a.label}: ~${formatDuration(a.cooldownUntil! - now)} left — ${a.cooldownReason ?? ""}`).join("\n")
				: "No account is on cooldown.",
			"info",
		);
	}

	function ruleSummary(store: StoreData, rule: AutoSwitchRule | undefined, provider: string): string {
		if (!rule) return "off";
		const from = rule.from.includes("*") ? "any" : rule.from.join(", ");
		const to = orderedTargets(store, rule, provider).map((a) => a.label).join(" → ") || "none";
		return `from [${from}] to [${to}]`;
	}

	async function editRule(ctx: ExtensionContext, config: Config, provider: string) {
		const store = readStore();
		const accounts = providerAccounts(store, provider);
		const existing = config.autoSwitch.rules.find((r) => r.provider === provider);
		// Step 1: accounts that may be switched away from.
		const from = new Set<string>(
			existing ? accounts.filter((a) => inList(existing.from, a)).map((a) => a.id) : accounts.map((a) => a.id),
		);
		for (;;) {
			const options = [...accounts.map((a) => `${from.has(a.id) ? "[x]" : "[ ]"} ${a.label}`), "Next →", "Disable auto-switch for this provider"];
			const choice = await ctx.ui.select(`${provider}: switch AWAY from which accounts when they hit a limit?`, options);
			if (!choice) return;
			if (choice === "Next →") break;
			if (choice.startsWith("Disable")) {
				config.autoSwitch.rules = config.autoSwitch.rules.filter((r) => r.provider !== provider);
				saveConfig(config);
				return;
			}
			const acc = accounts[options.indexOf(choice)];
			if (acc) from.has(acc.id) ? from.delete(acc.id) : from.add(acc.id);
		}
		// Step 2: targets in priority order.
		const to: Account[] = [];
		for (;;) {
			const remaining = accounts.filter((a) => !to.includes(a));
			const picked = to.map((a) => a.label).join(" → ") || "nothing yet";
			const options = [...remaining.map((a) => `+ ${a.label}`), "Done"];
			const choice = await ctx.ui.select(`${provider}: switch TO, in priority order (${picked})`, options);
			if (!choice) return;
			if (choice === "Done") break;
			const acc = remaining[options.indexOf(choice)];
			if (acc) to.push(acc);
			if (to.length === accounts.length) break;
		}
		const rule: AutoSwitchRule = {
			provider,
			from: from.size === accounts.length ? ["*"] : accounts.filter((a) => from.has(a.id)).map((a) => a.label),
			to: to.map((a) => a.label),
		};
		config.autoSwitch.rules = [...config.autoSwitch.rules.filter((r) => r.provider !== provider), rule];
		config.autoSwitch.enabled = true;
		saveConfig(config);
	}

	async function cmdAuto(ctx: ExtensionContext) {
		if (!ctx.hasUI) {
			ctx.ui.notify(`Edit ${configPath}`, "info");
			return;
		}
		for (;;) {
			const config = loadConfig();
			const store = readStore();
			const providers = [...new Set(store.accounts.map((a) => a.provider))];
			const a = config.autoSwitch;
			const onOff = (v: boolean) => (v ? "ON" : "OFF");
			const options = [
				`Auto-switch on limits: ${onOff(a.enabled)}`,
				`Continue automatically after switching: ${onOff(a.resume)}`,
				`Return to preferred account when its limit resets: ${onOff(a.returnToPreferred)}`,
				...providers.map((p) => `Rule ${p}: ${ruleSummary(store, config.autoSwitch.rules.find((r) => r.provider === p), p)}`),
				"Done",
			];
			const choice = await ctx.ui.select(`pi-accounts auto-switch (config: ${configPath})`, options);
			if (!choice || choice === "Done") return;
			const idx = options.indexOf(choice);
			if (idx === 0) a.enabled = !a.enabled;
			else if (idx === 1) a.resume = !a.resume;
			else if (idx === 2) a.returnToPreferred = !a.returnToPreferred;
			else {
				await editRule(ctx, config, providers[idx - 3]!);
				continue;
			}
			saveConfig(config);
		}
	}

	const HELP = [
		"/account                 pick an account to switch to",
		"/account list            list saved accounts (● = active)",
		"/account use <name>      switch (name, id or provider/name)",
		"/account add [name]      save the current login of a provider",
		"/account rename <name> <new>",
		"/account remove <name>   forget a saved account",
		"/account auto            configure auto-switch on usage limits",
		"/account cooldown [clear [name]]",
		"/account config          show file locations",
		"New logins via /login are detected automatically.",
	].join("\n");

	pi.registerCommand("account", {
		description: "Switch between saved accounts / API keys (pi-accounts)",
		getArgumentCompletions: (prefix: string) => {
			const tokens = prefix.split(/\s+/);
			if (tokens.length <= 1) {
				const items = SUBCOMMANDS.filter((s) => s.startsWith(tokens[0] ?? "")).map((s) => ({ value: s, label: s }));
				return items.length ? items : null;
			}
			const sub = tokens[0]!;
			if (!["use", "switch", "rename", "remove", "rm"].includes(sub) && !(sub === "cooldown" && tokens[1] === "clear")) return null;
			const partial = tokens[tokens.length - 1]!.replace(/^"/, "").toLowerCase();
			const head = tokens.slice(0, -1).join(" ");
			const items = readStore()
				.accounts.filter((a) => a.label.toLowerCase().startsWith(partial))
				.map((a) => ({ value: `${head} ${quote(a.label)}`, label: a.label, description: a.provider }));
			return items.length ? items : null;
		},
		handler: async (args, ctx) => {
			ctxRef = ctx;
			const [sub, ...rest] = tokenize(args ?? "");
			switch (sub) {
				case undefined:
					return ctx.hasUI ? cmdPick(ctx) : cmdList(ctx);
				case "list":
				case "ls":
					return cmdList(ctx);
				case "use":
				case "switch":
					if (!rest.length) return cmdPick(ctx);
					return cmdUse(ctx, rest.join(" "));
				case "add":
				case "save":
					return cmdAdd(ctx, rest);
				case "rename":
					return cmdRename(ctx, rest);
				case "remove":
				case "rm":
					return cmdRemove(ctx, rest);
				case "auto":
					return cmdAuto(ctx);
				case "cooldown":
					return cmdCooldown(ctx, rest);
				case "config":
					return ctx.ui.notify(`Config: ${configPath}\nAccounts (secrets!): ${storePath}`, "info");
				case "help":
					return ctx.ui.notify(HELP, "info");
				default:
					// `/account work` == `/account use work`
					return cmdUse(ctx, [sub, ...rest].join(" "));
			}
		},
	});
}
