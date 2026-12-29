import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import readlinePromises from 'node:readline/promises';
import type { BotConfig, JobMode, OriHarness, ProfileConfig, ReasoningEffort, RunnerConfig } from './types.js';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  inverse: '\x1b[7m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  gray: '\x1b[90m',
};

type TemplateMap = Record<string, ProfileConfig>;

interface FieldSpec {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'string[]' | 'select';
  choices?: string[];
  reloadTarget: 'ingress' | 'worker' | 'both';
  get: (p: ProfileConfig) => unknown;
  set: (p: ProfileConfig, val: unknown) => void;
}

function resolveTemplatePath(configPath: string): string {
  const candidates = [
    path.join(process.cwd(), 'config', 'profile.template.json'),
    path.join(path.dirname(configPath), 'profile.template.json'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`Nem található profile.template.json (${candidates.join(', ')})`);
}

function replacePlaceholders(obj: unknown, profileName: string): unknown {
  if (typeof obj === 'string') {
    return obj.replace(/\{\{PROFILE\}\}/g, profileName);
  }
  if (Array.isArray(obj)) {
    return obj.map((item) => replacePlaceholders(item, profileName));
  }
  if (obj && typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      out[k] = replacePlaceholders(v, profileName);
    }
    return out;
  }
  return obj;
}

function saveConfig(configPath: string, config: BotConfig): void {
  const tmpPath = `${configPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, configPath);
}

function runSystemctl(args: string[]): { ok: boolean; error?: string } {
  const isRoot = typeof process.getuid === 'function' ? process.getuid() === 0 : false;
  const cmd = isRoot ? 'systemctl' : 'sudo';
  const finalArgs = isRoot ? args : ['-n', 'systemctl', ...args];
  try {
    execFileSync(cmd, finalArgs, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
    return { ok: true };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg.split(/\r?\n/)[0] };
  }
}

export function reloadServices(opts: {
  profileName: string;
  reloadIngress: boolean;
  reloadWorker: boolean;
  enableWorker?: boolean;
}): { ok: boolean; messages: string[] } {
  const messages: string[] = [];
  let allOk = true;

  if (opts.reloadIngress) {
    const res = runSystemctl(['restart', 'forgebot-ingress']);
    if (res.ok) {
      messages.push(`${C.green}[OK]${C.reset} forgebot-ingress újratöltve`);
    } else {
      allOk = false;
      messages.push(`${C.red}[FAIL]${C.reset} forgebot-ingress restart: ${res.error}`);
    }
  }

  if (opts.reloadWorker) {
    const unit = `forgebot-worker@${opts.profileName}`;
    const args = opts.enableWorker ? ['enable', '--now', unit] : ['restart', unit];
    const res = runSystemctl(args);
    if (res.ok) {
      messages.push(`${C.green}[OK]${C.reset} ${unit} ${opts.enableWorker ? 'engedélyezve és elindítva' : 'újratöltve'}`);
    } else {
      allOk = false;
      messages.push(`${C.red}[FAIL]${C.reset} ${unit}: ${res.error}`);
    }
  }

  return { ok: allOk, messages };
}

async function promptTextLine(label: string, defaultVal?: string): Promise<string> {
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  const rl = readlinePromises.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const suffix = defaultVal !== undefined && defaultVal !== '' ? ` ${C.dim}[${defaultVal}]${C.reset}` : '';
    const ans = (await rl.question(`\n  ${C.bold}${label}${C.reset}${suffix}: `)).trim();
    return ans === '' && defaultVal !== undefined ? defaultVal : ans;
  } finally {
    rl.close();
  }
}

async function promptSelect(title: string, choices: string[], current?: string): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let idx = Math.max(0, current ? choices.indexOf(current) : 0);

    const draw = () => {
      const lines = [
        '\x1b[2J\x1b[H',
        `${C.bold}${C.cyan}╔══ ${title} ══${C.reset}`,
        `${C.gray}↑/↓: választ | Enter: elfogad | Esc / q: mégse${C.reset}`,
        '',
        ...choices.map((ch, i) => {
          const isSel = i === idx;
          const ptr = isSel ? `${C.cyan}▶${C.reset}` : ' ';
          const label = isSel ? `${C.bold}${C.inverse} ${ch} ${C.reset}` : ` ${ch} `;
          const curTag = ch === current ? ` ${C.dim}(jelenlegi)${C.reset}` : '';
          return `  ${ptr} ${label}${curTag}`;
        }),
      ];
      process.stdout.write(lines.join('\n') + '\n');
    };

    const cleanup = () => {
      process.stdin.off('keypress', onKey);
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
    };

    const onKey = (_str: string, key: readline.Key) => {
      if (key?.name === 'escape' || key?.name === 'q' || (key?.ctrl && key?.name === 'c')) {
        cleanup();
        resolve(null);
        return;
      }
      if (key?.name === 'up' || key?.name === 'k') {
        idx = (idx - 1 + choices.length) % choices.length;
        draw();
        return;
      }
      if (key?.name === 'down' || key?.name === 'j') {
        idx = (idx + 1) % choices.length;
        draw();
        return;
      }
      if (key?.name === 'return' || key?.name === 'enter') {
        cleanup();
        resolve(choices[idx]);
      }
    };

    readline.emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', onKey);
    draw();
  });
}

function buildFieldSpecs(p: ProfileConfig): FieldSpec[] {
  const ensureExec = () => {
    if (!p.execution) p.execution = { mode: 'local', fallback: 'none' };
    return p.execution;
  };
  const ensureChecks = () => {
    if (!p.checks) p.checks = { enabled: false, commands: [] };
    return p.checks;
  };

  const specs: FieldSpec[] = [
    {
      key: 'discord.guild_id',
      label: 'Discord Guild ID',
      type: 'string',
      reloadTarget: 'ingress',
      get: (x) => x.discord.guild_id,
      set: (x, v) => { x.discord.guild_id = String(v); },
    },
    {
      key: 'discord.channel_ids',
      label: 'Discord Channel ID-k (vesszővel)',
      type: 'string[]',
      reloadTarget: 'ingress',
      get: (x) => x.discord.channel_ids,
      set: (x, v) => { x.discord.channel_ids = v as string[]; },
    },
    {
      key: 'discord.ask_roles',
      label: 'Ask/Plan Role ID-k (vesszővel)',
      type: 'string[]',
      reloadTarget: 'ingress',
      get: (x) => x.discord.ask_roles ?? [],
      set: (x, v) => { x.discord.ask_roles = v as string[]; },
    },
    {
      key: 'discord.pr_roles',
      label: 'PR Role ID-k (vesszővel)',
      type: 'string[]',
      reloadTarget: 'ingress',
      get: (x) => x.discord.pr_roles ?? [],
      set: (x, v) => { x.discord.pr_roles = v as string[]; },
    },
    {
      key: 'discord.cooldown_sec',
      label: 'Cooldown (mp)',
      type: 'number',
      reloadTarget: 'ingress',
      get: (x) => x.discord.cooldown_sec ?? 15,
      set: (x, v) => { x.discord.cooldown_sec = Number(v); },
    },
    {
      key: 'discord.daily_pr_limit',
      label: 'Napi PR limit',
      type: 'number',
      reloadTarget: 'ingress',
      get: (x) => x.discord.daily_pr_limit ?? 15,
      set: (x, v) => { x.discord.daily_pr_limit = Number(v); },
    },
    {
      key: 'git.repo_url',
      label: 'Git Repo URL',
      type: 'string',
      reloadTarget: 'worker',
      get: (x) => x.git.repo_url,
      set: (x, v) => { x.git.repo_url = String(v); },
    },
    {
      key: 'git.base_branch',
      label: 'Base Branch',
      type: 'string',
      reloadTarget: 'worker',
      get: (x) => x.git.base_branch,
      set: (x, v) => { x.git.base_branch = String(v); },
    },
    {
      key: 'git.gh_token_env',
      label: 'GH Token Env név',
      type: 'string',
      reloadTarget: 'worker',
      get: (x) => x.git.gh_token_env,
      set: (x, v) => { x.git.gh_token_env = String(v); },
    },
    {
      key: 'execution.mode',
      label: 'Execution Mode',
      type: 'select',
      choices: ['local', 'remote-api'],
      reloadTarget: 'worker',
      get: (x) => x.execution?.mode ?? 'local',
      set: (x, v) => { ensureExec().mode = v as 'local' | 'remote-api'; },
    },
    {
      key: 'execution.fallback',
      label: 'Execution Fallback',
      type: 'select',
      choices: ['none', 'ssh'],
      reloadTarget: 'worker',
      get: (x) => x.execution?.fallback ?? 'none',
      set: (x, v) => { ensureExec().fallback = v as 'none' | 'ssh'; },
    },
    {
      key: 'execution.workspace_mode',
      label: 'Workspace Mode',
      type: 'select',
      choices: ['worktree', 'live'],
      reloadTarget: 'worker',
      get: (x) => x.execution?.workspace_mode ?? 'worktree',
      set: (x, v) => { ensureExec().workspace_mode = v as 'worktree' | 'live'; },
    },
    {
      key: 'execution.workspace_dir',
      label: 'Live Workspace Dir',
      type: 'string',
      reloadTarget: 'worker',
      get: (x) => x.execution?.workspace_dir ?? '',
      set: (x, v) => { ensureExec().workspace_dir = String(v); },
    },
    {
      key: 'execution.dirty_policy',
      label: 'Live Dirty Policy',
      type: 'select',
      choices: ['abort', 'allow'],
      reloadTarget: 'worker',
      get: (x) => x.execution?.dirty_policy ?? 'abort',
      set: (x, v) => { ensureExec().dirty_policy = v as 'abort' | 'allow'; },
    },
    {
      key: 'execution.rollback_on_fail',
      label: 'Live Rollback On Fail',
      type: 'boolean',
      choices: ['true', 'false'],
      reloadTarget: 'worker',
      get: (x) => x.execution?.rollback_on_fail ?? true,
      set: (x, v) => { ensureExec().rollback_on_fail = v === true || v === 'true'; },
    },
    {
      key: 'execution.commit_and_pr',
      label: 'Commit & PR',
      type: 'boolean',
      choices: ['true', 'false'],
      reloadTarget: 'worker',
      get: (x) => x.execution?.commit_and_pr ?? true,
      set: (x, v) => { ensureExec().commit_and_pr = v === true || v === 'true'; },
    },
    {
      key: 'execution.lock_key',
      label: 'Lock Key',
      type: 'string',
      reloadTarget: 'worker',
      get: (x) => x.execution?.lock_key ?? '',
      set: (x, v) => { ensureExec().lock_key = String(v); },
    },
    {
      key: 'execution.api_url',
      label: 'Remote API URL',
      type: 'string',
      reloadTarget: 'worker',
      get: (x) => x.execution?.api_url ?? '',
      set: (x, v) => { ensureExec().api_url = String(v); },
    },
    {
      key: 'execution.ssh_host',
      label: 'Remote SSH Host',
      type: 'string',
      reloadTarget: 'worker',
      get: (x) => x.execution?.ssh_host ?? '',
      set: (x, v) => { ensureExec().ssh_host = String(v); },
    },
    {
      key: 'env.openrouter_key_env',
      label: 'OpenRouter Key Env név',
      type: 'string',
      reloadTarget: 'worker',
      get: (x) => x.env.openrouter_key_env,
      set: (x, v) => { x.env.openrouter_key_env = String(v); },
    },
    {
      key: 'env.home_dir',
      label: 'Profil HOME könyvtár',
      type: 'string',
      reloadTarget: 'worker',
      get: (x) => x.env.home_dir,
      set: (x, v) => { x.env.home_dir = String(v); },
    },
    {
      key: 'checks.enabled',
      label: 'Checks engedélyezve',
      type: 'boolean',
      choices: ['true', 'false'],
      reloadTarget: 'worker',
      get: (x) => x.checks?.enabled ?? false,
      set: (x, v) => { ensureChecks().enabled = v === true || v === 'true'; },
    },
    {
      key: 'checks.commands',
      label: 'Check parancsok (vesszővel)',
      type: 'string[]',
      reloadTarget: 'worker',
      get: (x) => x.checks?.commands ?? [],
      set: (x, v) => { ensureChecks().commands = v as string[]; },
    },
  ];

  for (const mode of ['ask', 'plan', 'pr'] as JobMode[]) {
    specs.push(
      {
        key: `runners.${mode}.adapter`,
        label: `[${mode}] Adapter`,
        type: 'select',
        choices: ['ori', 'openrouter', 'opencode', 'claude'],
        reloadTarget: 'worker',
        get: (x) => x.runners[mode]?.adapter ?? 'ori',
        set: (x, v) => { x.runners[mode].adapter = v as RunnerConfig['adapter']; },
      },
      {
        key: `runners.${mode}.harness`,
        label: `[${mode}] Ori Harness`,
        type: 'select',
        choices: ['ori-code', 'claude', 'antigravity'],
        reloadTarget: 'worker',
        get: (x) => x.runners[mode]?.harness ?? 'ori-code',
        set: (x, v) => { x.runners[mode].harness = v as OriHarness; },
      },
      {
        key: `runners.${mode}.model`,
        label: `[${mode}] Modell`,
        type: 'string',
        reloadTarget: 'both',
        get: (x) => x.runners[mode]?.model ?? '',
        set: (x, v) => { x.runners[mode].model = String(v); },
      },
      {
        key: `runners.${mode}.reasoning_effort`,
        label: `[${mode}] Reasoning Effort`,
        type: 'select',
        choices: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'persistent'],
        reloadTarget: 'worker',
        get: (x) => x.runners[mode]?.reasoning_effort ?? 'medium',
        set: (x, v) => { x.runners[mode].reasoning_effort = v as ReasoningEffort; },
      },
      {
        key: `runners.${mode}.fallback_models`,
        label: `[${mode}] Fallback Modellek (vesszővel)`,
        type: 'string[]',
        reloadTarget: 'worker',
        get: (x) => x.runners[mode]?.fallback_models ?? [],
        set: (x, v) => { x.runners[mode].fallback_models = v as string[]; },
      }
    );
  }

  return specs;
}

export async function runProfileGenerator(configPath: string): Promise<string> {
  const templatePath = resolveTemplatePath(configPath);
  const templates = JSON.parse(fs.readFileSync(templatePath, 'utf8')) as TemplateMap;
  const tplNames = Object.keys(templates);

  const tplName = await promptSelect('PROFIL SABLON VÁLASZTÁS', tplNames, tplNames[0]);
  if (!tplName) return 'Profil létrehozás megszakítva.';

  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as BotConfig;
  const rawName = await promptTextLine('Új profil neve (pl. laravel-dev)');
  const profileName = rawName.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!profileName) return 'Profil létrehozás megszakítva (üres név).';
  if (config.profiles[profileName]) return `Hiba: '${profileName}' profil már létezik!`;

  const prof = replacePlaceholders(structuredClone(templates[tplName]), profileName) as ProfileConfig;

  prof.discord.guild_id = await promptTextLine('Discord Guild ID', prof.discord.guild_id);
  const chansRaw = await promptTextLine('Discord Channel ID-k (vesszővel)', prof.discord.channel_ids.join(','));
  prof.discord.channel_ids = chansRaw.split(',').map((s) => s.trim()).filter(Boolean);

  prof.git.repo_url = await promptTextLine('Git Repo URL', prof.git.repo_url);
  prof.git.base_branch = await promptTextLine('Base Branch', prof.git.base_branch);
  prof.git.gh_token_env = await promptTextLine('GH Token Env név', prof.git.gh_token_env);
  prof.env.openrouter_key_env = await promptTextLine('OpenRouter Key Env név', prof.env.openrouter_key_env);

  if (prof.execution?.workspace_mode === 'live') {
    prof.execution.workspace_dir = await promptTextLine('Live Workspace Dir', prof.execution.workspace_dir ?? '');
  }
  if (prof.execution?.mode === 'remote-api') {
    prof.execution.api_url = await promptTextLine('Remote API URL', prof.execution.api_url ?? '');
    prof.execution.ssh_host = await promptTextLine('Remote SSH Host', prof.execution.ssh_host ?? '');
  }

  for (const mode of ['ask', 'plan', 'pr'] as JobMode[]) {
    const r = prof.runners[mode];
    const h = await promptSelect(`[${mode}] Ori Harness választása`, ['ori-code', 'claude', 'antigravity'], r.harness ?? 'ori-code');
    if (h) r.harness = h as OriHarness;
    r.model = await promptTextLine(`[${mode}] Modell`, r.model);
  }

  config.profiles[profileName] = prof;
  saveConfig(configPath, config);
  fs.mkdirSync(prof.env.home_dir, { recursive: true });

  const doReload = await promptSelect('Live reload (forgebot-ingress + worker indítása)?', ['Igen', 'Nem'], 'Igen');
  if (doReload === 'Igen') {
    const res = reloadServices({ profileName, reloadIngress: true, reloadWorker: true, enableWorker: true });
    return `Profil '${profileName}' mentve (${tplName}). ${res.messages.join(' | ')}`;
  }
  return `Profil '${profileName}' mentve (${tplName}).`;
}

export async function runProfileEditor(configPath: string): Promise<string> {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as BotConfig;
  const names = Object.keys(config.profiles);
  if (names.length === 0) return 'Nincs szerkeszthető profil a configban.';

  const profileName = await promptSelect('PROFIL VÁLASZTÁS SZERKESZTÉSHEZ', names, names[0]);
  if (!profileName) return 'Profil szerkesztés megszakítva.';

  const prof = config.profiles[profileName];
  const specs = buildFieldSpecs(prof);

  return new Promise<string>((resolve) => {
    let cursor = 0;
    let dirty = false;
    let needIngress = false;
    let needWorker = false;
    let msg = '';
    let busy = false;

    const draw = () => {
      const rows = Math.max(10, (process.stdout.rows || 28) - 7);
      const half = Math.floor(rows / 2);
      const start = Math.max(0, Math.min(cursor - half, Math.max(0, specs.length - rows)));
      const visible = specs.slice(start, start + rows);
      const cols = Math.min(process.stdout.columns || 110, 120);
      const hr = C.gray + '─'.repeat(cols) + C.reset;

      const lines: string[] = [
        '\x1b[2J\x1b[H',
        `${C.bold}${C.cyan}╔══ PROFIL SZERKESZTŐ: ${profileName} ══${C.reset} ${dirty ? `${C.yellow}[mentetlen]${C.reset}` : ''}`,
        `${C.gray}↑/↓: sor választás | Enter: szerkesztés | s: mentés + live reload | q/Esc: kilépés${C.reset}`,
        hr,
      ];

      visible.forEach((s, i) => {
        const realIdx = start + i;
        const isSel = realIdx === cursor;
        const ptr = isSel ? `${C.cyan}▶${C.reset}` : ' ';
        const rawVal = s.get(prof);
        const valStr = Array.isArray(rawVal) ? rawVal.join(', ') : String(rawVal ?? '');
        const isSelectType = s.type === 'select' || s.type === 'boolean';
        const tag = isSelectType ? `${C.yellow}[select]${C.reset}` : `${C.dim}[text]  ${C.reset}`;
        const label = isSel ? `${C.bold}${C.inverse} ${s.label.padEnd(34)} ${C.reset}` : ` ${s.label.padEnd(34)} `;
        const valColor = isSelectType ? C.cyan : C.green;
        lines.push(`${ptr} ${label} ${tag} ${valColor}${valStr || '-'}${C.reset}`);
      });

      lines.push(hr);
      lines.push(`  ${C.dim}Sor ${cursor + 1}/${specs.length}${C.reset}${msg ? `  ${msg}` : ''}`);
      process.stdout.write(lines.join('\n') + '\n');
    };

    const finish = (text: string) => {
      process.stdin.off('keypress', onKey);
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      resolve(text);
    };

    const editCurrentField = async () => {
      busy = true;
      process.stdin.off('keypress', onKey);
      const spec = specs[cursor];
      const cur = spec.get(prof);
      const curStr = Array.isArray(cur) ? cur.join(', ') : String(cur ?? '');

      try {
        if ((spec.type === 'select' || spec.type === 'boolean') && spec.choices) {
          const picked = await promptSelect(`${spec.label}`, spec.choices, curStr);
          if (picked !== null && picked !== curStr) {
            spec.set(prof, spec.type === 'boolean' ? picked === 'true' : picked);
            dirty = true;
            if (spec.reloadTarget === 'ingress' || spec.reloadTarget === 'both') needIngress = true;
            if (spec.reloadTarget === 'worker' || spec.reloadTarget === 'both') needWorker = true;
            msg = `${C.green}Módosítva:${C.reset} ${spec.key} = ${picked}`;
          }
        } else {
          const nextRaw = await promptTextLine(spec.label, curStr);
          if (spec.type === 'number') {
            const num = Number(nextRaw);
            if (!Number.isFinite(num)) {
              msg = `${C.red}Érvénytelen szám!${C.reset}`;
            } else if (num !== Number(cur)) {
              spec.set(prof, num);
              dirty = true;
              if (spec.reloadTarget === 'ingress' || spec.reloadTarget === 'both') needIngress = true;
              if (spec.reloadTarget === 'worker' || spec.reloadTarget === 'both') needWorker = true;
              msg = `${C.green}Módosítva:${C.reset} ${spec.key} = ${num}`;
            }
          } else if (spec.type === 'string[]') {
            const arr = nextRaw.split(',').map((s) => s.trim()).filter(Boolean);
            spec.set(prof, arr);
            dirty = true;
            if (spec.reloadTarget === 'ingress' || spec.reloadTarget === 'both') needIngress = true;
            if (spec.reloadTarget === 'worker' || spec.reloadTarget === 'both') needWorker = true;
            msg = `${C.green}Módosítva:${C.reset} ${spec.key}`;
          } else if (nextRaw !== curStr) {
            spec.set(prof, nextRaw);
            dirty = true;
            if (spec.reloadTarget === 'ingress' || spec.reloadTarget === 'both') needIngress = true;
            if (spec.reloadTarget === 'worker' || spec.reloadTarget === 'both') needWorker = true;
            msg = `${C.green}Módosítva:${C.reset} ${spec.key} = ${nextRaw}`;
          }
        }
      } finally {
        readline.emitKeypressEvents(process.stdin);
        if (process.stdin.isTTY) process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on('keypress', onKey);
        busy = false;
        draw();
      }
    };

    const onKey = (_str: string, key: readline.Key) => {
      if (busy) return;
      if (key?.name === 'q' || key?.name === 'escape' || (key?.ctrl && key?.name === 'c')) {
        finish(dirty ? 'Szerkesztés elvetve (nem lett mentve).' : 'Kilépve a szerkesztőből.');
        return;
      }
      if (key?.name === 'up' || key?.name === 'k') {
        cursor = (cursor - 1 + specs.length) % specs.length;
        draw();
        return;
      }
      if (key?.name === 'down' || key?.name === 'j') {
        cursor = (cursor + 1) % specs.length;
        draw();
        return;
      }
      if (key?.name === 'return' || key?.name === 'enter') {
        void editCurrentField();
        return;
      }
      if (key?.name === 's') {
        if (!dirty) {
          finish('Nem történt módosítás.');
          return;
        }
        saveConfig(configPath, config);
        fs.mkdirSync(prof.env.home_dir, { recursive: true });
        const res = reloadServices({ profileName, reloadIngress: needIngress, reloadWorker: needWorker });
        finish(`Profil '${profileName}' mentve. ${res.messages.join(' | ')}`);
      }
    };

    readline.emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', onKey);
    draw();
  });
}
