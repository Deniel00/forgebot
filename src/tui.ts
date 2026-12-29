import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { BotConfig } from './types.js';
import { openDb } from './db.js';
import { runProfileEditor, runProfileGenerator } from './tui-profiles.js';

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  inverse: '\x1b[7m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  gray: '\x1b[90m',
};

type LogViewMode = 'log' | 'events';

interface WorkerRow {
  worker_id: string;
  profile: string;
  pid: number | null;
  state: string;
  current_job_id: string | null;
  last_heartbeat: number;
  last_error: string | null;
}

interface JobRow {
  id: string;
  profile: string;
  mode: string;
  status: string;
  phase: string;
  model: string | null;
  branch_name: string | null;
  ori_session_id: string | null;
  pr_url: string | null;
  error_message: string | null;
  log_path: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

interface FileRow {
  file_path: string;
  additions: number;
  deletions: number;
}

interface EventRow {
  ts: number;
  kind: string;
  payload_json: string;
}

function colorStatus(status: string): string {
  const padded = status.padEnd(12);
  if (status === 'completed' || status === 'pr_opened' || status === 'idle') return `${C.green}${padded}${C.reset}`;
  if (status === 'running') return `${C.cyan}${padded}${C.reset}`;
  if (status === 'waiting_lock' || status === 'queued' || status === 'paused') return `${C.yellow}${padded}${C.reset}`;
  if (status === 'failed' || status === 'stale') return `${C.red}${padded}${C.reset}`;
  return `${C.gray}${padded}${C.reset}`;
}

function formatAge(ts: number | null, nowSec: number): string {
  if (!ts) return '-';
  const diff = Math.max(0, nowSec - ts);
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m${diff % 60}s`;
  return `${Math.floor(diff / 3600)}h${Math.floor((diff % 3600) / 60)}m`;
}

function formatDuration(job: JobRow, nowSec: number): string {
  if (!job.started_at) return '-';
  const end = job.finished_at ?? nowSec;
  const sec = Math.max(0, end - job.started_at);
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${sec % 60}s`;
}

function tailFile(filePath: string | null, maxLines = 10): string[] {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return content
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean)
      .slice(-maxLines);
  } catch {
    return [];
  }
}

function render(
  dbPath: string,
  schemaPath: string,
  selectedIndex: number,
  logMode: LogViewMode,
  statusBanner: string
): { output: string; jobCount: number; clampedIndex: number } {
  const db = openDb(dbPath, schemaPath);
  const nowSec = Math.floor(Date.now() / 1000);

  const workers = db
    .prepare(
      'SELECT worker_id, profile, pid, state, current_job_id, last_heartbeat, last_error FROM workers ORDER BY worker_id'
    )
    .all() as WorkerRow[];

  const jobs = db
    .prepare(`
      SELECT id, profile, mode, status, phase, model, branch_name, ori_session_id,
             pr_url, error_message, log_path, created_at, started_at, finished_at
      FROM jobs
      ORDER BY created_at DESC
      LIMIT 12
    `)
    .all() as JobRow[];

  const clampedIndex = jobs.length === 0 ? 0 : Math.min(Math.max(0, selectedIndex), jobs.length - 1);
  const selectedJob = jobs[clampedIndex];

  const files = selectedJob
    ? (db
        .prepare('SELECT file_path, additions, deletions FROM job_files WHERE job_id = ?')
        .all(selectedJob.id) as FileRow[])
    : [];

  const events = selectedJob
    ? (db
        .prepare('SELECT ts, kind, payload_json FROM job_events WHERE job_id = ? ORDER BY id DESC LIMIT 8')
        .all(selectedJob.id) as EventRow[])
    : [];

  db.close();

  const cols = Math.min(process.stdout.columns || 110, 120);
  const hr = C.gray + '─'.repeat(cols) + C.reset;
  const clock = new Date().toLocaleTimeString('hu-HU', { hour12: false });

  const lines: string[] = [
    '\x1b[2J\x1b[H',
    `${C.bold}${C.cyan}╔══ FORGEBOT TUI v0.4.3 ══${C.reset} ${C.dim}[${clock}]${C.reset}  ${C.gray}↑/↓: választ | l: log/events | n: új profil | e: szerkeszt | r: retry | c: cancel | q: kilép${C.reset}`,
    hr,
    `${C.bold}WORKERS (${workers.length})${C.reset}`,
  ];

  if (workers.length === 0) {
    lines.push(`  ${C.dim}Nincs regisztrált worker.${C.reset}`);
  } else {
    for (const w of workers) {
      const hbAge = Math.max(0, nowSec - w.last_heartbeat);
      const hbStr = hbAge > 20 ? `${C.red}⚠ ${hbAge}s${C.reset}` : `${C.green}${hbAge}s${C.reset}`;
      const errStr = w.last_error ? ` ${C.red}err="${w.last_error.replace(/\s+/g, ' ').slice(0, 48)}"${C.reset}` : '';
      lines.push(
        `  ${C.bold}${w.worker_id.padEnd(24)}${C.reset} pid=${String(w.pid ?? '-').padEnd(7)} ${colorStatus(w.state)} hb=${hbStr.padEnd(14)} job=${C.cyan}${(w.current_job_id ?? '-').padEnd(13)}${C.reset}${errStr}`
      );
    }
  }

  lines.push(hr);
  lines.push(`${C.bold}RECENT JOBS (${jobs.length})${C.reset}`);

  if (jobs.length === 0) {
    lines.push(`  ${C.dim}Nincs még job az adatbázisban.${C.reset}`);
  } else {
    jobs.forEach((j, idx) => {
      const isSel = idx === clampedIndex;
      const pointer = isSel ? `${C.cyan}▶${C.reset}` : ' ';
      const idStr = isSel ? `${C.bold}${C.inverse} ${j.id} ${C.reset}` : ` ${j.id} `;
      const dur = formatDuration(j, nowSec).padEnd(7);
      const age = formatAge(j.created_at, nowSec).padEnd(6);
      const model = (j.model ?? '-').slice(0, 26).padEnd(26);
      lines.push(
        `${pointer}${idStr} ${j.profile.padEnd(16)} !${j.mode.padEnd(4)} ${colorStatus(j.status)} ${j.phase.padEnd(14)} ${C.dim}${model}${C.reset} dur=${dur} age=${age}`
      );
    });
  }

  lines.push(hr);

  if (selectedJob) {
    lines.push(
      `${C.bold}JOB RÉSZLETEK: ${C.cyan}${selectedJob.id}${C.reset} ${C.dim}(branch=${selectedJob.branch_name ?? '-'} | session=${selectedJob.ori_session_id ?? '-'})${C.reset}`
    );
    if (selectedJob.pr_url) {
      lines.push(`  ${C.green}PR:${C.reset} ${selectedJob.pr_url}`);
    }
    if (selectedJob.error_message) {
      lines.push(`  ${C.red}Hiba:${C.reset} ${selectedJob.error_message.replace(/\s+/g, ' ').slice(0, cols - 10)}`);
    }

    if (files.length > 0) {
      lines.push(`  ${C.bold}Módosított fájlok (${files.length}):${C.reset}`);
      for (const f of files.slice(0, 6)) {
        lines.push(`    ${C.green}+${f.additions}${C.reset}/${C.red}-${f.deletions}${C.reset}  ${f.file_path}`);
      }
      if (files.length > 6) {
        lines.push(`    ${C.dim}... és még ${files.length - 6} fájl${C.reset}`);
      }
    }

    lines.push(
      `  ${C.bold}TASK ${logMode === 'log' ? 'LOG TAIL' : 'EVENTS'}${C.reset} ${C.dim}(váltás: 'l' | fájl: ${selectedJob.log_path ?? '-'})${C.reset}`
    );

    if (logMode === 'log') {
      const logLines = tailFile(selectedJob.log_path, 9);
      if (logLines.length === 0) {
        lines.push(`    ${C.dim}(nincs még log kimenet)${C.reset}`);
      } else {
        for (const l of logLines) {
          lines.push(`    ${C.gray}${l.slice(0, cols - 6)}${C.reset}`);
        }
      }
    } else {
      if (events.length === 0) {
        lines.push(`    ${C.dim}(nincs esemény)${C.reset}`);
      } else {
        for (const ev of [...events].reverse()) {
          const t = new Date(ev.ts * 1000).toLocaleTimeString('hu-HU', { hour12: false });
          lines.push(`    ${C.dim}${t}${C.reset} ${C.magenta}${ev.kind.padEnd(15)}${C.reset} ${ev.payload_json.slice(0, cols - 30)}`);
        }
      }
    }
  }

  if (statusBanner) {
    lines.push(hr);
    lines.push(`  ${C.yellow}ℹ ${statusBanner}${C.reset}`);
  }

  return { output: lines.join('\n'), jobCount: jobs.length, clampedIndex };
}

export async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cfgIdx = args.indexOf('--config');
  if (cfgIdx === -1) throw new Error('Használat: node dist/tui.js --config <path>');

  const configPath = args[cfgIdx + 1];
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as BotConfig;
  const dbPath = path.join(config.data_dir, 'forgebot.sqlite');
  const schemaPath = path.join(process.cwd(), 'schema.sql');

  readline.emitKeypressEvents(process.stdin);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);

  let selectedIndex = 0;
  let logMode: LogViewMode = 'log';
  let lastJobCount = 0;
  let statusBanner = '';
  let inModal = false;

  const draw = () => {
    if (inModal) return;
    const res = render(dbPath, schemaPath, selectedIndex, logMode, statusBanner);
    selectedIndex = res.clampedIndex;
    lastJobCount = res.jobCount;
    process.stdout.write(res.output + '\n');
  };

  draw();
  let timer = setInterval(draw, 1500);

  const runModal = async (fn: () => Promise<string>) => {
    inModal = true;
    clearInterval(timer);
    process.stdin.off('keypress', onKeypress);
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    try {
      statusBanner = await fn();
    } catch (err) {
      statusBanner = err instanceof Error ? err.message : String(err);
    } finally {
      readline.emitKeypressEvents(process.stdin);
      if (process.stdin.isTTY) process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.on('keypress', onKeypress);
      inModal = false;
      draw();
      timer = setInterval(draw, 1500);
    }
  };

  const onKeypress = (_str: string, key: readline.Key) => {
    if (inModal) return;
    if (key?.name === 'q' || (key?.ctrl && key?.name === 'c')) {
      clearInterval(timer);
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      process.exit(0);
    }
    if (key?.name === 'up' || key?.name === 'k') {
      selectedIndex = Math.max(0, selectedIndex - 1);
      draw();
      return;
    }
    if (key?.name === 'down' || key?.name === 'j') {
      if (lastJobCount > 0) selectedIndex = Math.min(lastJobCount - 1, selectedIndex + 1);
      draw();
      return;
    }
    if (key?.name === 'l') {
      logMode = logMode === 'log' ? 'events' : 'log';
      draw();
      return;
    }
    if (key?.name === 'n') {
      void runModal(() => runProfileGenerator(configPath));
      return;
    }
    if (key?.name === 'e') {
      void runModal(() => runProfileEditor(configPath));
      return;
    }
    if (key?.name === 'r') {
      const db = openDb(dbPath, schemaPath);
      db.prepare("UPDATE jobs SET status = 'queued', phase = 'queued', cancel_requested = 0, error_message = NULL WHERE status = 'failed'").run();
      db.close();
      statusBanner = 'Failed jobok újra sorba állítva.';
      draw();
    }
    if (key?.name === 'c') {
      const db = openDb(dbPath, schemaPath);
      db.prepare("UPDATE jobs SET cancel_requested = 1 WHERE status IN ('running', 'waiting_lock')").run();
      db.close();
      statusBanner = 'Aktív jobok megszakítása kérve.';
      draw();
    }
  };

  process.stdin.on('keypress', onKeypress);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
