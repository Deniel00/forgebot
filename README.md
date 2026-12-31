# ForgeBot (`v0.4.3`)

A profile-routed, Discord-controlled AI coding agent orchestrator, worker daemon, and interactive TUI built for Linux/Debian servers (containers, VMs, or bare-metal).

Trigger coding tasks, architectural plans, or read-only Q&A directly from Discord channels and threads—with live progress checklists, isolated Git worktrees or safe live-folder coding, automated test checks, and GitHub Pull Request creation.

---

## Architecture & Workflow

```text
Discord (!ask / !plan / !pr or thread follow-up)
  │
  ▼
forgebot-ingress (src/ingress.ts)
  ├─ Validates profile, Discord roles, cooldowns & daily PR limits
  ├─ Posts a rich starter embed, opens a thread, and deletes the raw command message
  └─ Enqueues the job into SQLite (forgebot.sqlite)
  │
  ▼
forgebot-worker@<profile> (src/worker.ts)
  ├─ local (worktree): Bare mirror cache -> isolated git worktree -> PR
  ├─ local (live):     Locks real workspace_dir -> snapshot -> agent -> checks -> rollback on fail
  └─ remote-api / ssh: Submits to remote runner API with SSH fallback & live polling
  │
  ▼
AI Runner (src/runner.ts)
  ├─ Unified `ori` launcher: `ori-code`, `claude`, `antigravity` (`agy`)
  ├─ Automatic `fallback_models` chain on rate limits / 429 errors
  └─ Streams `stream-json` tool calls, TodoWrite checklists & session IDs to Discord
```

---

## Key Features

### 1. Discord Interface & Clean Threads
- **Three Modes:**
  - `!ask <prompt>` — Read-only Q&A about the repository.
  - `!plan <prompt>` — Read-only step-by-step implementation plan.
  - `!pr <prompt>` — Edits code, runs configured test/lint checks, pushes branch, and opens a GitHub PR (or updates the existing PR in a thread).
- **Clean Channel UX:** Channel commands are replaced with a rich embed card (`📌 <jobId>` showing target profile, mode, model, requester, and prompt), a dedicated thread is opened on that embed, and the user's original command message is deleted.
- **Thread Follow-ups & Retries:** Reply in any job thread to continue the work (preserving `context_branch` and `ori_session_id`), or type `retry` / `újra` to re-run.
- **Plan → PR:** In a completed `!plan` thread, send `!pr` (optionally `!pr <extra instruction>`) to start a PR job from the saved plan. ForgeBot opens a brand-new thread for the PR task in the parent channel and links it to the original plan job.
- **Live Rich Embeds:** Displays real-time **Pipeline (`Folyamat`)** and **Agent Steps (`Agent lépések`)** checklists (`✅` / `🔄` / `⬜` / `❌`), modified file stats, and live trace lines.

### 2. Unified `ori` AI Harness Support
- **`ori-code`**: Runs `ori ori-code exec` with `--cwd`, `--reasoning-effort`, and automatic `ses_...` session capture/resumption across thread follow-ups (`--session`).
- **`claude`**: Runs `ori claude` with `--output-format stream-json --verbose`, `TodoWrite` / tool-use step extraction, and read-only enforcement in `!ask`/`!plan`.
- **`antigravity` (`agy`)**: Runs `ori antigravity` with `--output-format stream-json`, `--effort` forwarding, and `--mode plan` vs `accept-edits`.
- **Rate-Limit Fallbacks:** Configure `fallback_models` per runner so rate-limited models (e.g. `openrouter/free`) automatically fall back to secondary models.

### 2b. MCP Gateway (`forgebot-mcp-gateway`)
- Optional, profile-gated gateway (`src/mcp-gateway/`, `config/mcp-gateway.example.json`, `systemd/forgebot-mcp-gateway.service`) exposing the official MCP Streamable HTTP endpoint on `127.0.0.1:8090/mcp`.
- Short-lived, hashed, revocable bearer tokens are issued over a worker-only Unix control socket; the worker passes an `0600` temporary `--mcp-config` file to supported adapters (`claude`, `ori` + `claude`). Tokens are never placed in argv, logs or the agent environment.
- Canonical tool catalog with per-profile/mode permissions: `ask`/`plan` get read-only CodeWalker tools only; `pr` additionally gets Blender and artifact tools. Upstream-advertised lists can only narrow the catalog, and every call is re-authorized.
- Transactional SQLite leases pin a Blender job to one node (default capacity 1 per node) with monotonic fencing; an unresolved write timeout quarantines the node until operator verification.
- Write tools require an agent-supplied `idempotency_key`; timed-out writes are never automatically retried, and unknown Blender outcomes block further writes on that node.
- `artifacts.push` / `artifacts.pull` use SFTP with relative-path and symlink validation, streaming size/SHA-256 verification, quotas, temporary files and atomic rename; `artifacts.push` can reconcile by content hash.
- Audit log (`audit.jsonl`) records decisions/results/node/fencing/artifact metadata without tokens, authorization headers, SFTP credentials or raw parameters.
- If MCP is disabled (`mcp.enabled: false`) the worker never contacts the gateway; optional MCP jobs fall back to running without MCP on gateway outage, while required MCP jobs fail before spawning the agent. The worker unit does not depend on the gateway unit.
- Agent processes should run under the restricted `forgebot-agent` identity (`runner.agent_uid` / `runner.agent_gid`, provisioned by `scripts/provision-user.sh`), isolated from the worker-only `forgebot-worker` control-socket group and control token.

### 3. Execution Modes (`worktree`, `live`, `remote-api`)
- **`worktree` (default):** Clones/fetches a bare mirror and creates an isolated `git worktree` per job, cleans up after completion, and opens/updates a GitHub PR via `gh`.
  - **Commit identity:** Resolved automatically so `git commit` never fails for a missing `.gitconfig` under the `forgebot` service user. Order: profile override (`git.author_name` / `git.author_email`) → worktree git config → worker repo local config → last commit author in the worktree → `gh` auth (`gh api user`, GitHub noreply email) → built-in `ForgeBot <forgebot@localhost>` fallback. Commits are created with `--no-verify` and `commit.gpgsign=false`.
- **`live` (Real Folder Coding):** Works directly inside an existing `workspace_dir` (e.g. `/var/www/laravel-dev`).
  - **Full-run locking** via `lock_key` prevents concurrent edits.
  - **`dirty_policy`**: `abort` (refuse to start if uncommitted changes exist) or `allow` (snapshot with `git stash create`).
  - **`rollback_on_fail`**: Automatically restores the folder to its exact pre-prompt state on cancel, agent failure, or failed checks (using `git clean -fd`, preserving `.env`, `vendor/`, and `node_modules/`).
  - **`commit_and_pr`**: Set to `false` for instant live-coding without creating commits/PRs.
- **`remote-api` + `ssh` fallback:** Offloads execution to a remote runner over HTTPS Bearer API (with live status/step polling) or SSH fallback.

### 4. Interactive TUI (`npm run tui`)
- **Live Dashboard:** Worker PIDs, states, heartbeat age warnings, selectable job list (`↑`/`↓`), modified files, and toggleable (`l`) live task log tailing (`runs/<job_id>.log`) or SQLite `job_events`.
- **Quick Actions:** `r` to re-queue failed jobs, `c` to cancel running jobs.
- **Profile Generator (`n`):** Template-driven (`config/profile.template.json`) wizard for `worktree`, `live`, and `remote` profiles.
- **Profile Editor (`e`):** Line-selectable, field-by-field editor with interactive `[select]` pickers for enum/boolean fields and automatic live `systemctl` reload of only the affected services (`forgebot-ingress` and/or `forgebot-worker@<profile>`).

### 5. Environment Diagnostics (`npm run env-check`)
Verifies `node`, `git`, `gh`, `ssh`, `ori`, `claude`, `agy`, `opencode`, per-profile `HOME` `.ori` auth state, SSH keys, and runner binary availability.

---

## Installation & Server Setup

### 1. Provision User & Directories (Debian / Ubuntu)
```bash
sudo bash scripts/provision-user.sh
```
Creates the `forgebot` (`1500:1500`) user/group and prepares `/opt/forgebot`, `/var/lib/forgebot`, and `/etc/forgebot`.

### 2. Install Dependencies & Build
```bash
cd /opt/forgebot
npm install
npm run build
```

### 3. Configure Profiles & Environment
- Copy `config/profiles.example.json` to `/etc/forgebot/profiles.json` and customize it (or use `npm run tui` → `n` to generate profiles interactively).
- Set `DISCORD_BOT_TOKEN` in `/etc/forgebot/global.env`.
- Set per-profile API keys (`OPENROUTER` / `GH_TOKEN` / `REMOTE_RUNNER_TOKEN`) in `/etc/forgebot/profiles/<profile>.env`.
- Initialize `ori` auth per profile `HOME` so non-interactive workers don't block:
  ```bash
  sudo -u forgebot HOME=/var/lib/forgebot/profiles/<profile>/home OPENROUTER_API_KEY=... ori login
  ```
- If using `antigravity` (`agy`) installed under `/root/.local/bin/agy`, copy it to `/usr/local/bin/agy` so the `forgebot` user can execute it:
  ```bash
  install -m 0755 "$(readlink -f /root/.local/bin/agy)" /usr/local/bin/agy
  ```

### 4. Verify & Start `systemd` Services
```bash
npm run env-check
systemctl enable --now forgebot-ingress
systemctl enable --now forgebot-worker@<profile>
```
*(For local `live` mode, add your `workspace_dir` to `ReadWritePaths=` in `systemd/forgebot-worker@.service`.)*

---

## Required Discord Bot Setup

**Privileged Gateway Intents (Discord Developer Portal → Bot):**
- **Message Content Intent**: Enabled

**Server / Channel Permissions:**
- `View Channels`
- `Send Messages`
- `Send Messages in Threads`
- `Create Public Threads` *(and/or `Create Private Threads`)*
- `Embed Links`
- `Read Message History`
- `Manage Messages` *(required to delete the user's original command message after opening the embed thread)*

---

## License
[MIT](LICENSE)
