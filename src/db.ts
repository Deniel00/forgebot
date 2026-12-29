import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(dbPath: string, schemaPath: string): Database.Database {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const schema = fs.readFileSync(schemaPath, 'utf8');
  db.exec(schema);

  const cols = db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  if (!colNames.has('context_branch')) {
    db.exec('ALTER TABLE jobs ADD COLUMN context_branch TEXT');
  }
  if (!colNames.has('parent_job_id')) {
    db.exec('ALTER TABLE jobs ADD COLUMN parent_job_id TEXT');
  }
  if (!colNames.has('ori_session_id')) {
    db.exec('ALTER TABLE jobs ADD COLUMN ori_session_id TEXT');
  }
  if (!colNames.has('plan_summary')) {
    db.exec('ALTER TABLE jobs ADD COLUMN plan_summary TEXT');
  }

  return db;
}

export function upsertHeartbeat(
  db: Database.Database,
  workerId: string,
  profile: string,
  state: 'idle' | 'running' | 'waiting_lock' | 'paused' | 'stale',
  currentJobId: string | null,
  lastError: string | null = null
): void {
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT INTO workers (worker_id, profile, pid, state, current_job_id, last_heartbeat, last_error)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(worker_id) DO UPDATE SET
      pid = excluded.pid,
      state = excluded.state,
      current_job_id = excluded.current_job_id,
      last_heartbeat = excluded.last_heartbeat,
      last_error = excluded.last_error
  `).run(workerId, profile, process.pid, state, currentJobId, now, lastError);
}

export function appendEvent(
  db: Database.Database,
  jobId: string,
  kind: string,
  payload: unknown
): void {
  const ts = Math.floor(Date.now() / 1000);
  db.prepare(
    'INSERT INTO job_events (job_id, ts, kind, payload_json) VALUES (?, ?, ?, ?)'
  ).run(jobId, ts, kind, JSON.stringify(payload));
}
