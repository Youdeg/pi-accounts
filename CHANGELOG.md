# Changelog

## [0.1.0] - 2026-12-02

- Multiple saved logins per provider (OAuth seats, API keys), global switching via `/account`.
- Automatic detection of new `/login`s with add / replace / ignore prompt.
- Identity detection for Anthropic (org-aware) and ChatGPT/Codex (workspace-aware) OAuth.
- Auto-switch on usage limits with per-provider from/to rules, cooldowns, auto-resume and return-to-preferred.
