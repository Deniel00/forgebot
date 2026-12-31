# Changelog — forgebot-lxc

## [Unreleased]
### Added
- `forgebot-mcp-gateway` TypeScript systemd szolgáltatás (`src/mcp-gateway/`, `127.0.0.1:8090/mcp`) a hivatalos MCP SDK-val: kanonikus eszközkatalógus és profil+mód engedélyek, rövid életű hashelt tokenek worker-only Unix socket vezérlőcsatornán, tranzakciós SQLite Blender-leaserek node-rögzítéssel/fencinggel/karanténnal, írások kötelező idempotencia-kulccsal és timeout utáni tiltással, SFTP artifact push/pull útvonal-/symlink-/méret-/hash-ellenőrzéssel és kvótával, titkok nélküli auditnapló.
- `config/mcp-gateway.example.json`, `systemd/forgebot-mcp-gateway.service`, `src/mcp-integration.ts`: worker-oldali MCP munkamenet-életciklus, `0600` ideiglenes MCP-konfigurációs fájl, heartbeat/close, opcionális/ kötelező viselkedés gateway leállásnál; `src/runner.ts` natív `--mcp-config` injektálás (`claude`, `ori` + `claude`) és környezet-tisztítás; opcionális `forgebot-agent` izolált identitás (`agent_uid`/`agent_gid`, `setpriv`).
- `test/`: gateway-, token-, lease-, idempotencia-, artifact-, config- és worker-integrációs tesztek (`npm test`).

- Plan → PR indítás: befejezett `!plan` threadben a `!pr` (vagy `!pr <kiegészítő instrukció>`) parancs a mentett tervből új `pr` jobot indít, és a szülő csatornán új threadet nyit neki (`parent_job_id` a plan jobra mutat).
- `src/worker.ts`: `!plan` jobok eredménye a `jobs.plan_summary` oszlopba kerül, ami a tervből indított PR prompt alapja; a plan végső üzenete jelzi a `!pr` lehetőséget.
- `src/db.ts`: idempotens `plan_summary` oszlop migráció meglévő SQLite adatbázisokhoz.

## [0.4.3] — 2026-12-28
### Fixed
- `schema.sql` és `src/db.ts`: pótolva a `context_branch` és `parent_job_id` oszlopok, automatikus `ALTER TABLE` migrációval meglévő SQLite adatbázisokhoz.
- `src/worker.ts`: nem nulla `exitCode` esetén azonnali hibaágra futtatás (nem próbál `checks`-et vagy `gh pr create`-et futtatni), valamint `console.error` naplózás a `logPath` megjelöléssel.
- Verziószámok egységesítése (`0.4.3`) a `package.json`, `README.md` és `src/tui.ts` fájlokban.

## [0.4.0] — 2026-12-26
### Added
- `execution` blokk (`mode`: `'local' | 'remote-api'`, `fallback`: `'ssh' | 'none'`, `lock_key`, `api_url`, `token_env`, `ssh_host`, `ssh_user`, `ssh_key_path`, `shared_mount_dir`) a `src/types.ts` és `config/profiles.example.json` fájlokban.
- `scripts/provision-user.sh`: egységes `1500`-as UID/GID (`forgebot`) létrehozás/migrálás, `/opt/forgebot`, `/var/lib/forgebot`, `/etc/forgebot` és opcionális közös mount könyvtár előkészítés.
- `src/lock.ts`: `lock_key`-alapú lockfájlok (`locks/<lock_key>.lock`), hogy a távoli vagy más célpontú jobok ne fogják meg a lokális build/teszt sorokat.
- `src/remote-runner.ts`: aszinkron `remote-api` adapter (Bearer tokenes `POST /v1/jobs`, `GET /v1/jobs/:id`, `POST /v1/jobs/:id/cancel`, `GET /v1/jobs/:id/patch`) automatikus `ssh` fallback támogatással.
- `src/worker.ts`: `execution.mode` routing (`local` worktree vs. `remote-api` + `ssh` fallback), cél-specifikus `lock_key` átadás, `testbed` hookok megőrzése.

## [0.3.0] — 2026-12-26
### Added
- `git worktree` + helyi bare mirror cache (`mirror_cache_dir`) a `src/worker.ts`-ben.
- Közös heavy build lock (`withHeavyLock`) a párhuzamos teszt/build futások LXC-szintű korlátozásához (`waiting_lock` státusz).
- `src/discord-notifier.ts` + `src/worker.ts` bekötés.
- Cancel támogatás (`SIGTERM` -> `SIGKILL` process groupra) és `src/tui.ts` `c` billentyű.
- `systemd/forgebot-build.service` (`Type=oneshot` külön build unit).
- `.gitignore` és `.github/workflows/build.yml`.

## [0.2.0] — 2026-12-26
### Added
- Átnevezés `prbot` -> `forgebot`, `/opt/forgebot`, `/var/lib/forgebot`, `/etc/forgebot`.
- `tsconfig.json` és `src/ingress.ts` pótolva.
- Opcionális `testbed` blokk és `pre_hook` / `post_hook` támogatás.

## [0.1.0] — 2026-12-26
### Added
- Kezdeti `prbot-lxc` starter csomag.
