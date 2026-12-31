# AGENTS.md — ForgeBot Developer & Agent Guide

This file contains technical context, conventions, and invariants for AI coding agents working in this repository.

## Project Overview
`forgebot` (`v0.4.3`) is a TypeScript/Node.js (ESM) system designed for Linux/Debian servers. It routes Discord commands (`!ask`, `!plan`, `!pr`) and thread follow-ups into an SQLite job queue, executes AI coding harnesses (`ori`, `claude`, `antigravity`, `opencode`, `openrouter`), runs verification checks, and reports live progress back to Discord embeds or opens GitHub PRs.

## Runtime Paths (Production)
- Code & build: `/opt/forgebot`
- State & workspaces: `/var/lib/forgebot` (`forgebot.sqlite`, `mirrors/`, `worktrees/`, `runs/`, `locks/`, `profiles/<profile>/home/`)
- Config & env: `/etc/forgebot/profiles.json`, `/etc/forgebot/global.env`, `/etc/forgebot/profiles/<profile>.env`

## Repository Map
- `src/types.ts` — Shared types (`BotConfig`, `ProfileConfig`, `ExecutionConfig`, `RunnerConfig`, `StepItem`, `RunnerResult`)
- `src/db.ts` — SQLite WAL connection (`openDb`), automatic `ALTER TABLE` schema migrations, worker heartbeats, and `job_events`
- `src/ingress.ts` — Discord gateway listener, role/cooldown/daily-limit checks, rich starter embed + thread creation + command message cleanup, thread follow-ups/retries
- `src/worker.ts` — Job queue consumer, `worktree` / `live` / `remote-api` routing, `withHeavyLock`, live snapshot & rollback, checks, git commit/push & `gh pr create`
- `src/runner.ts` — AI agent execution (`ori` harnesses: `ori-code`, `claude`, `antigravity`; `openrouter`; `opencode`; `claude`), `stream-json` & markdown checklist parsing, `fallback_models` retry on rate limits, `ses_...` session ID extraction
- `src/remote-runner.ts` — Async Bearer-token `remote-api` client (`POST /v1/jobs`, polling, cancel, patch) + `ssh` fallback
- `src/discord-notifier.ts` — Debounced Discord REST embed updater (pipeline `Folyamat` + `Agent lépések` checklists, modified files, live trace)
- `src/lock.ts` — `lock_key`-based file locking (`locks/<lock_key>.lock`)
- `src/tui.ts` & `src/tui-profiles.ts` — Terminal UI dashboard (worker heartbeats, job selection, log/event tailing, interactive profile generator & line-select field editor with live `systemctl` reload)
- `src/env-check.ts` — Environment & binary readiness diagnostic CLI
- `src/mcp-integration.ts` — Worker-side MCP control-socket client, temp `0600` MCP config lifecycle, agent env scrubbing (no gateway/SDK imports)
- `src/mcp-gateway/` — Standalone `forgebot-mcp-gateway` service (official MCP SDK, policy, tokens/sessions, SQLite leases, idempotency, SFTP artifacts, audit)
- `config/mcp-gateway.example.json` & `systemd/forgebot-mcp-gateway.service` — Gateway example config and systemd unit
- `config/profiles.example.json` & `config/profile.template.json` — Example configs and TUI profile templates
- `scripts/provision-user.sh` — Provisions `forgebot` (`1500:1500`) user/group and runtime directories
- `systemd/` — `forgebot-build.service`, `forgebot-ingress.service`, `forgebot-worker@.service`

## Build & Verification
```bash
npm run build       # tsc -p tsconfig.json -> dist/
npm test            # build + node --test test/*.test.mjs
npm run env-check   # Check binaries, profile dirs, and env keys
npm run tui         # Launch TUI dashboard
```

## Critical Invariants
1. **ESM Imports:** `package.json` sets `"type": "module"`. All relative TypeScript imports must use `.js` extensions (e.g., `import { openDb } from './db.js'`).
2. **Database Migrations:** Updating `schema.sql` alone does not alter existing `forgebot.sqlite` files. Always add idempotent `PRAGMA table_info(jobs)` + `ALTER TABLE` checks in `src/db.ts`.
3. **Ori Harness Quirks:**
   - `ori antigravity` rejects `--reasoning-effort`; pass `--effort <level>` to `agy` after `--` (and map `persistent` -> `max`, `minimal` -> `low`).
   - `ori claude` requires `--verbose` alongside `--output-format stream-json` in `-p` print mode.
4. **Live Workspace Safety:**
   - In `workspace_mode: "live"`, wrap the entire run in `withHeavyLock`, never delete `workspace_dir` in `finally`, and on rollback use `git clean -fd` (never `-fdx`) so `.gitignore`d files like `.env`, `vendor/`, and `node_modules/` are preserved.
5. **Security:** Never commit `config/profiles.json`, `.env` files, or SSH/TLS keys.
