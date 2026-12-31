import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const GATEWAY_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  profile TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('ask', 'plan', 'pr')),
  workspace_dir TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  lease_expires_at INTEGER NOT NULL,
  closed_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed', 'expired')),
  node_id TEXT,
  node_fencing INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions (status, lease_expires_at);

CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  max_expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tokens_session ON tokens (session_id);

CREATE TABLE IF NOT EXISTS node_state (
  node_id TEXT PRIMARY KEY,
  fencing_counter INTEGER NOT NULL DEFAULT 0,
  quarantined INTEGER NOT NULL DEFAULT 0,
  quarantine_reason TEXT,
  quarantined_at INTEGER,
  write_blocked INTEGER NOT NULL DEFAULT 0,
  write_block_reason TEXT,
  write_blocked_at INTEGER
);

CREATE TABLE IF NOT EXISTS leases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  slot INTEGER NOT NULL,
  session_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  fencing INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'released', 'expired', 'quarantined')),
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  released_at INTEGER,
  UNIQUE (node_id, fencing)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_active_lease_slot
  ON leases (node_id, slot) WHERE state = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS idx_active_lease_session
  ON leases (session_id) WHERE state = 'active';

CREATE TABLE IF NOT EXISTS ops (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  node_id TEXT,
  fencing INTEGER,
  state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'succeeded', 'unknown', 'resolved')),
  result_json TEXT,
  error_kind TEXT,
  content_sha256 TEXT,
  content_size INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (job_id, tool, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_ops_node_state ON ops (node_id, state);

CREATE TABLE IF NOT EXISTS artifact_usage (
  node_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (node_id, job_id)
);
`;

export function openGatewayDb(stateDir: string): Database.Database {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const dbPath = path.join(stateDir, 'gateway.sqlite');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(GATEWAY_SCHEMA);
  try {
    fs.chmodSync(dbPath, 0o600);
  } catch {}
  return db;
}
