import type Database from 'better-sqlite3';

export type OpState = 'pending' | 'running' | 'succeeded' | 'unknown' | 'resolved';

export interface OpRecord {
  id: number;
  session_id: string;
  job_id: string;
  tool: string;
  idempotency_key: string;
  node_id: string | null;
  fencing: number | null;
  state: OpState;
  result_json: string | null;
  error_kind: string | null;
  content_sha256: string | null;
  content_size: number | null;
  created_at: number;
  updated_at: number;
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export class IdempotencyStore {
  constructor(private readonly db: Database.Database) {}

  findByKey(jobId: string, tool: string, key: string): OpRecord | undefined {
    return this.db
      .prepare('SELECT * FROM ops WHERE job_id = ? AND tool = ? AND idempotency_key = ?')
      .get(jobId, tool, key) as OpRecord | undefined;
  }

  /**
   * Atomically reserves an idempotency key. Returns either the freshly created
   * 'pending' op or the existing op (in which case no new upstream call starts).
   */
  createOp(input: {
    session_id: string;
    job_id: string;
    tool: string;
    idempotency_key: string;
    node_id: string | null;
    fencing: number | null;
    content_sha256?: string | null;
    content_size?: number | null;
  }): { created: true; op: OpRecord } | { created: false; op: OpRecord } {
    const now = nowSec();
    const tx = this.db.transaction((): { created: true; op: OpRecord } | { created: false; op: OpRecord } => {
      const existing = this.findByKey(input.job_id, input.tool, input.idempotency_key);
      if (existing) return { created: false, op: existing };
      const info = this.db
        .prepare(
          `INSERT INTO ops (session_id, job_id, tool, idempotency_key, node_id, fencing, state,
                            content_sha256, content_size, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`
        )
        .run(
          input.session_id,
          input.job_id,
          input.tool,
          input.idempotency_key,
          input.node_id,
          input.fencing,
          input.content_sha256 ?? null,
          input.content_size ?? null,
          now,
          now
        );
      const op = this.db
        .prepare('SELECT * FROM ops WHERE id = ?')
        .get(Number(info.lastInsertRowid)) as OpRecord;
      return { created: true, op };
    });
    return tx.immediate();
  }

  markRunning(opId: number, nodeId: string, fencing: number): void {
    this.db
      .prepare(
        "UPDATE ops SET state = 'running', node_id = ?, fencing = ?, updated_at = ? WHERE id = ? AND state IN ('pending', 'unknown')"
      )
      .run(nodeId, fencing, nowSec(), opId);
  }

  markSucceeded(opId: number, resultJson: string): void {
    this.db
      .prepare(
        "UPDATE ops SET state = 'succeeded', result_json = ?, updated_at = ? WHERE id = ?"
      )
      .run(resultJson, nowSec(), opId);
  }

  markUnknown(opId: number, errorKind: string): void {
    this.db
      .prepare(
        "UPDATE ops SET state = 'unknown', error_kind = ?, updated_at = ? WHERE id = ? AND state IN ('pending', 'running')"
      )
      .run(errorKind, nowSec(), opId);
  }

  updateContentMeta(opId: number, sha256: string, size: number): void {
    this.db
      .prepare('UPDATE ops SET content_sha256 = ?, content_size = ?, updated_at = ? WHERE id = ?')
      .run(sha256, size, nowSec(), opId);
  }

  countUnresolvedForNode(nodeId: string): number {
    const r = this.db
      .prepare(
        "SELECT COUNT(*) AS c FROM ops WHERE node_id = ? AND state IN ('pending', 'running', 'unknown')"
      )
      .get(nodeId) as { c: number };
    return r.c;
  }
}
