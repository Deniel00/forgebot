import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { BotConfig, JobMode } from './types.js';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
};

let failCount = 0;
let warnCount = 0;

function ok(label: string, detail?: string): void {
  console.log(`  ${C.green}[OK]${C.reset}   ${label}${detail ? ` ${C.dim}(${detail})${C.reset}` : ''}`);
}

function warn(label: string, detail?: string): void {
  warnCount++;
  console.log(`  ${C.yellow}[WARN]${C.reset} ${label}${detail ? ` ${C.dim}(${detail})${C.reset}` : ''}`);
}

function fail(label: string, detail?: string): void {
  failCount++;
  console.log(`  ${C.red}[FAIL]${C.reset} ${label}${detail ? ` ${C.dim}(${detail})${C.reset}` : ''}`);
}

function findBinary(name: string, extraPaths: string[] = []): string | null {
  for (const p of extraPaths) {
    if (fs.existsSync(p)) return p;
  }
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split(/\r?\n/)[0]
      ?.trim();
    return out || null;
  } catch {
    return null;
  }
}

function getVersion(binPath: string, args: string[] = ['--version']): string {
  try {
    const out = execFileSync(binPath, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return out.split(/\r?\n/)[0]?.slice(0, 80) ?? 'installed';
  } catch {
    return 'installed';
  }
}

function checkBinaries(): Record<string, string | null> {
  console.log(`\n${C.bold}${C.cyan}=== 1. Rendszer binárisok és agent CLI-k ===${C.reset}`);

  ok('node', process.version);

  const bins: Array<{ name: string; extra?: string[]; required: boolean; verArgs?: string[]; hint?: string }> = [
    { name: 'git', required: true },
    { name: 'gh', required: true },
    { name: 'ssh', required: true, verArgs: ['-V'] },
    { name: 'ori', extra: ['/usr/local/bin/ori'], required: true },
    {
      name: 'claude',
      extra: ['/usr/local/bin/claude', '/root/.local/bin/claude', `${process.env.HOME ?? ''}/.local/bin/claude`],
      required: false,
      hint: 'ori claude futtatáshoz szükséges lehet',
    },
    {
      name: 'agy',
      extra: ['/usr/local/bin/agy', '/root/.local/bin/agy', `${process.env.HOME ?? ''}/.local/bin/agy`],
      required: false,
      hint: 'Antigravity CLI: ha /root/.local/bin/agy alatt van, másold /usr/local/bin/agy-ba a forgebot usernek',
    },
    { name: 'opencode', extra: ['/usr/local/bin/opencode'], required: false },
  ];

  const found: Record<string, string | null> = {};

  for (const b of bins) {
    const p = findBinary(b.name, b.extra);
    found[b.name] = p;
    if (p) {
      const ver = getVersion(p, b.verArgs);
      if (p.startsWith('/root/')) {
        warn(b.name, `${p} — csak rootnak látszik! Másold /usr/local/bin/${b.name}-ba (${ver})`);
      } else {
        ok(b.name, `${p} | ${ver}`);
      }
    } else if (b.required) {
      fail(b.name, b.hint ?? 'nem található a PATH-ban');
    } else {
      warn(b.name, b.hint ?? 'nem telepített (opcionális)');
    }
  }

  return found;
}

function checkProfiles(configPath: string, bins: Record<string, string | null>): void {
  console.log(`\n${C.bold}${C.cyan}=== 2. Konfiguráció és profilok (${configPath}) ===${C.reset}`);

  if (!fs.existsSync(configPath)) {
    warn('Konfig fájl', `Nem található: ${configPath}`);
    return;
  }

  let config: BotConfig;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as BotConfig;
    ok('profiles.json', `${Object.keys(config.profiles).length} profil betöltve`);
  } catch (err) {
    fail('profiles.json', err instanceof Error ? err.message : String(err));
    return;
  }

  if (fs.existsSync(config.data_dir)) {
    ok('data_dir', config.data_dir);
  } else {
    warn('data_dir', `Még nem létezik: ${config.data_dir}`);
  }

  for (const [name, prof] of Object.entries(config.profiles)) {
    console.log(`\n  ${C.bold}Profil: ${name}${C.reset}`);

    if (fs.existsSync(prof.env.home_dir)) {
      const oriDir = path.join(prof.env.home_dir, '.ori');
      if (fs.existsSync(oriDir)) {
        ok('home_dir & .ori', prof.env.home_dir);
      } else {
        warn(
          'home_dir (.ori hiányzik)',
          `${prof.env.home_dir} — futtasd: sudo -u forgebot HOME=${prof.env.home_dir} OPENROUTER_API_KEY=... ori login`
        );
      }
    } else {
      warn('home_dir', `Még nem létezik: ${prof.env.home_dir}`);
    }

    if (process.env[prof.env.openrouter_key_env]) {
      ok(`env:${prof.env.openrouter_key_env}`, 'beállítva');
    } else {
      warn(`env:${prof.env.openrouter_key_env}`, 'nincs a jelenlegi shell env-ben (systemd EnvironmentFile-ban lehet)');
    }

    if (process.env[prof.git.gh_token_env]) {
      ok(`env:${prof.git.gh_token_env}`, 'beállítva');
    } else {
      warn(`env:${prof.git.gh_token_env}`, 'nincs a jelenlegi shell env-ben');
    }

    if (prof.git.ssh_key_path) {
      if (fs.existsSync(prof.git.ssh_key_path)) {
        ok('ssh_key_path', prof.git.ssh_key_path);
      } else {
        fail('ssh_key_path', `Hiányzó SSH kulcs: ${prof.git.ssh_key_path}`);
      }
    }

    for (const mode of ['ask', 'plan', 'pr'] as JobMode[]) {
      const r = prof.runners[mode];
      if (!r) {
        warn(`runner:${mode}`, 'nincs definiálva');
        continue;
      }
      const harness = r.adapter === 'ori' ? (r.harness ?? 'ori-code') : r.adapter;
      const neededBin =
        r.adapter === 'ori'
          ? harness === 'antigravity'
            ? 'agy'
            : harness === 'claude'
            ? 'claude'
            : 'ori'
          : r.adapter === 'openrouter'
          ? null
          : r.adapter;

      if (neededBin && !bins[neededBin]) {
        fail(`runner:${mode}`, `${r.adapter}/${harness} (${r.model}) — hiányzó bináris: ${neededBin}`);
      } else {
        const fb = r.fallback_models?.length ? ` | fallback=[${r.fallback_models.join(', ')}]` : '';
        ok(`runner:${mode}`, `${r.adapter}/${harness} | ${r.model}${fb}`);
      }
    }
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const cfgIdx = args.indexOf('--config');
  const configPath = cfgIdx !== -1 ? args[cfgIdx + 1] : '/etc/forgebot/profiles.json';

  console.log(`${C.bold}=== FORGEBOT ENV CHECK ===${C.reset}`);
  const bins = checkBinaries();
  checkProfiles(configPath, bins);

  console.log(`\n${C.bold}=== Összegzés ===${C.reset}`);
  console.log(`  Hibák: ${failCount > 0 ? C.red : C.green}${failCount}${C.reset} | Figyelmeztetések: ${warnCount > 0 ? C.yellow : C.green}${warnCount}${C.reset}\n`);
  process.exit(failCount > 0 ? 1 : 0);
}

main();
