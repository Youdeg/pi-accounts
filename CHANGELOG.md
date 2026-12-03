# Changelog

## [0.1.1] - 2026-12-03

- Active account is shown next to the provider/model in the footer, e.g. `(anthropic, seat-a) claude-opus-4-5`, in the footer's gray (`statusPlacement`).
- Hardening after review: never overwrite corrupt JSON, atomic store writes with `.bak`, rotated refresh tokens saved under the auth lock, correct limit attribution, headless Pi no longer answers login prompts.

## [0.1.0] - 2026-12-02

- Multiple saved logins per provider (OAuth seats, API keys), global switching via `/account`.
- Automatic detection of new `/login`s with add / replace / ignore prompt.
- Identity detection for Anthropic (org-aware) and ChatGPT/Codex (workspace-aware) OAuth.
- Auto-switch on usage limits with per-provider from/to rules, cooldowns, auto-resume and return-to-preferred.
