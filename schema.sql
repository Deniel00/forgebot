PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  profile TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('ask', 'plan', 'pr')),
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  thread_id TEXT,
  status_message_id TEXT,
  requester_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  plan_summary TEXT,
  phase TEXT NOT NULL DEFAULT 'queued',
  status TEXT NOT NULL DEFAULT 'queued' CHECK (
    status IN ('queued', 'waiting_lock', 'running', 'pr_opened', 'completed', 'failed', 'cancelled')
  ),
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  runner TEXT NOT NULL,
  model TEXT,
  branch_name TEXT,
  context_branch TEXT,
  parent_job_id TEXT,
  ori_session_id TEXT,
  pr_url TEXT,
  exit_code INTEGER,
  error_message TEXT,
  duration_sec INTEGER,
  log_path TEXT,
  diff_path TEXT,
  worker_id TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_jobs_queue ON jobs (profile, status, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs (status, lease_expires_at);

CREATE TABLE IF NOT EXISTS job_files (
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  additions INTEGER NOT NULL DEFAULT 0,
  deletions INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, file_path)
);

CREATE TABLE IF NOT EXISTS workers (
  worker_id TEXT PRIMARY KEY,
  profile TEXT NOT NULL,
  pid INTEGER,
  state TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('idle', 'running', 'waiting_lock', 'paused', 'stale')),
  current_job_id TEXT,
  last_heartbeat INTEGER NOT NULL,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS job_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_job_ts ON job_events (job_id, id);
