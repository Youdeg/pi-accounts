# pi-accounts

A [Pi](https://pi.dev) extension that keeps **several logins per provider** and lets you **switch between them in one command**. You can also turn on **auto-switch when an account hits its usage limit**.

It works with any provider that Pi stores in `auth.json`:

- Several subscription seats on the **same e-mail**, for example two Claude Team premium seats in different organizations, or several ChatGPT workspaces.
- Accounts on different e-mails.
- Several API keys for one provider.
- Any mix of the above.

## Install

```bash
pi install git:github.com/Youdeg/pi-accounts
```

Then restart Pi or run `/reload`.

## Quick start

1. Run `/login` and sign in to the first account. pi-accounts sees the new login and asks what to do with it. Choose **Add as a new account** and give it a name, e.g. `seat-1`.
2. Run `/login` again. On the provider's page, pick the other organization, workspace or account. Choose **Add as a new account** again and name it `seat-2`.
   If the first login was made before pi-accounts was installed, it also offers to save that previous login.
3. Switch accounts with any of these:
   ```
   /account            # pick from a list
   /account seat-1     # switch directly
   /account use seat-2
   ```

The active account is shown in the footer, right next to the provider and model (same gray as the rest):

```
↑12k ↓3k $0.42 (sub) 12%/200k                    (anthropic, seat-1) claude-opus-4-5 • high
```

(If Pi only shows the model, it becomes `(seat-1) claude-opus-4-5`.) Set `"statusPlacement": "statusLine"` to show it in the extension status line instead, or `"showStatus": false` to hide it.

Switching is **global**. It writes the chosen credential into `~/.pi/agent/auth.json`, and every running Pi uses it from the next request on.

## Commands

| Command | What it does |
| --- | --- |
| `/account` | Pick an account to switch to |
| `/account <name>` / `/account use <name>` | Switch. `<name>` can be a name, an id or `provider/name` |
| `/account list` | List saved accounts. `●` marks the active one; limited accounts show their cooldown |
| `/account add [name]` | Save a provider's current login without going through `/login`. `provider/name` picks the provider |
| `/account rename <name> <new>` | Rename an account. Auto-switch rules are updated too |
| `/account remove <name>` | Forget a saved account. `auth.json` is not touched |
| `/account auto` | Interactive auto-switch setup |
| `/account cooldown [clear [name]]` | Show or clear usage-limit cooldowns |
| `/account config` | Show where the files are |

## What happens after `/login`

pi-accounts watches `auth.json`. When a provider's credential changes, it decides which case it is:

| Case | Action |
| --- | --- |
| Token refresh of a saved account | Silently saves the new tokens. OAuth refresh tokens rotate, so this is required |
| The credential belongs to a saved account (switch from another Pi window, re-login into the same account) | Marks that account active and syncs its tokens |
| A login into an account that is not saved | Asks: **Add as a new account**, **Replace saved account "…"**, or **Don't save, just use it** |

Accounts are told apart by identity, not by e-mail:

- **Anthropic OAuth:** account uuid + organization uuid, from `/api/oauth/profile`. Two seats on one e-mail in different orgs are different accounts.
- **ChatGPT / Codex OAuth:** user id + workspace id (`chatgpt_account_id`), read from the token.
- **API keys:** a hash of the key.
- **Other OAuth providers:** JWT claims if there are any. Otherwise it decides by "the old token was about to expire".

Set `"onLogin"` in the config to `"add"`, `"replace"` or `"ignore"` to skip the question.

## Auto-switch on usage limits

The easiest way to set it up is `/account auto`:

1. Turn auto-switch on.
2. For each provider, choose which accounts may be switched **away from**.
3. Choose which accounts may be switched **to**, in priority order.

When a request on the active account fails with a limit (HTTP `429`, or an error such as "usage limit reached"):

1. The account is put on cooldown until the reset time the provider reports. If the provider reports none, it uses `defaultCooldownMinutes`.
2. pi-accounts switches to the next allowed account that is not on cooldown. With several accounts it rotates through them instead of going back and forth between two.
3. Pi's own retry, or [pi-limits-wait](https://github.com/gee666/pi-limits-wait), retries with the new account. If the run had already ended with the error, pi-accounts asks the model to continue (`resume`). There are at most `maxResumes` such resumes in a row.
4. With `returnToPreferred`, it switches back to a higher-priority account once that account's cooldown is over.

### Config

The config lives in `~/.pi/agent/pi-accounts/config.json`. It is created on first run, contains no secrets, and you can edit it by hand.

```jsonc
{
  "onLogin": "ask",            // ask | add | replace | ignore
  "showStatus": true,
  "statusPlacement": "model",  // model | statusLine
  "autoSwitch": {
    "enabled": true,
    "resume": true,
    "maxResumes": 3,
    "defaultCooldownMinutes": 60,
    "statuses": [429],
    "errorPatterns": ["usage[ _]limit", "rate[ _]?limit", "too many requests", "quota", "limit reached", "limit exceeded", "\\b429\\b"],
    "returnToPreferred": false,
    "rules": [
      // anthropic: either seat may be left; prefer seat-1, then seat-2
      { "provider": "anthropic", "from": ["*"], "to": ["seat-1", "seat-2"] },
      // openai-codex: only switch away from "work", never onto it
      { "provider": "openai-codex", "from": ["work"], "to": ["personal"] }
    ]
  }
}
```

In `from` / `to`, an entry is an account name or id, or `"*"` for all accounts. A provider without a rule never auto-switches. A rule with provider `"*"` applies to every provider that has no rule of its own.

## Files

| File | Contents |
| --- | --- |
| `~/.pi/agent/pi-accounts/store.json` | Saved accounts **including credentials** (mode 0600). Keep it private |
| `~/.pi/agent/pi-accounts/config.json` | Settings |
| `~/.pi/agent/pi-accounts/debug.log` | Only written when `PI_ACCOUNTS_DEBUG=1`. Records decisions, never credentials |

`PI_CODING_AGENT_DIR` is respected.

## Notes and limits

- **Using the same seat outside Pi.** If you also use a saved OAuth account in another tool, such as Claude Code or the Codex CLI, that tool can rotate the refresh token. The copy stored here then stops working. Fix it with `/login` into that account: pi-accounts recognizes it and updates the saved copy.
- **Pi without the extension.** Writes to `auth.json` use the same `proper-lockfile` lock as Pi. A token refresh made by a Pi that does not have this extension loaded is picked up the next time pi-accounts starts.
- **Footer label.** Pi has no API for adding text to the model part of the footer, so pi-accounts wraps the built-in footer's render. If a Pi update changes the footer layout, the label simply disappears (switch to `statusLine`). Custom footers from other extensions are not modified.
- **Status code detection.** Some providers do not report the HTTP status to extensions. For them, auto-switch reacts to the error message instead (`errorPatterns`).

## Development

```bash
npm install
npm test                       # unit tests (node --test, no build step)
node test/e2e-rpc.mjs          # drives `pi --mode rpc` in an isolated agent dir
node test/e2e-autoswitch.mjs   # fake provider returns 429 for one key, expects a switch
```

## License

MIT
