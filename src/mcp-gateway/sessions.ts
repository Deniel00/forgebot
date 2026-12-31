import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { GatewayConfig, JobMode, SessionRecord, TokenAuthContext } from './types.js';
import { LeaseService } from './leases.js';
import { generateToken, hashToken } from './tokens.js';
import { isJobMode } from './policy.js';

export class SessionError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export interface CreateSessionInput {
  job_id: string;
  profile: string;
  mode: JobMode;
  workspace_dir: string;
  deadline_at?: number;
}

export interface CreateSessionResult {
  session_id: string;
  token: string;
  expires_at: number;
  deadline_at: number;
}

export class SessionService {
  constructor(
    private readonly db: Database.Database,
    private readonly getConfig: () => GatewayConfig,
    private readonly leases: LeaseService
  ) {}

  createSession(input: CreateSessionInput): CreateSessionResult {
    const cfg = this.getConfig();
    const now = nowSec();
    if (!input.job_id || !/^[A-Za-z0-9_.-]+$/.test(input.job_id)) {
      throw new SessionError('Érvénytelen job_id.', 'invalid_job_id');
    }
    if (!input.profile || !/^[A-Za-z0-9_.-]+$/.test(input.profile)) {
      throw new SessionError('Érvénytelen profile.', 'invalid_profile');
    }
    if (!isJobMode(input.mode)) {
      throw new SessionError('Érvénytelen mód.', 'invalid_mode');
    }
    if (
      typeof input.workspace_dir !== 'string' ||
      !input.workspace_dir.startsWith('/') ||
      input.workspace_dir.includes('\0') ||
      input.workspace_dir.includes('\n')
    ) {
      throw new SessionError('Érvénytelen workspace_dir (abszolút útvonal szükséges).', 'invalid_workspace');
    }
    const requestedDeadline = input.deadline_at ?? now + cfg.session.max_session_sec;
    if (!Number.isFinite(requestedDeadline) || requestedDeadline <= now) {
      throw new SessionError('A határidő már lejárt.', 'invalid_deadline');
    }
    const deadline_at = Math.min(Math.floor(requestedDeadline), now + cfg.session.max_session_sec);
    const lease_expires_at = Math.min(deadline_at, now + cfg.session.heartbeat_timeout_sec);

    const sessionId = `ses_${crypto.randomBytes(16).toString('hex')}`;
    const token = generateToken(32);
    const tokenHash = hashToken(token);
    const maxExpiresAt = Math.min(now + cfg.token.max_lifetime_sec, deadline_at);
    const expiresAt = Math.min(now + cfg.token.ttl_sec, maxExpiresAt);

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO sessions (id, job_id, profile, mode, workspace_dir, created_at, deadline_at, lease_expires_at, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')`
        )
        .run(
          sessionId,
          input.job_id,
          input.profile,
          input.mode,
          input.workspace_dir,
          now,
          deadline_at,
          lease_expires_at
        );
      this.db
        .prepare(
          `INSERT INTO tokens (token_hash, session_id, created_at, expires_at, max_expires_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .run(tokenHash, sessionId, now, expiresAt, maxExpiresAt);
    });
    tx.immediate();

    return { session_id: sessionId, token, expires_at: expiresAt, deadline_at };
  }

  getSession(sessionId: string): SessionRecord | undefined {
    return this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(sessionId) as SessionRecord | undefined;
  }

  heartbeat(sessionId: string): { expires_at: number; lease_expires_at: number } {
    const cfg = this.getConfig();
    const now = nowSec();
    const tx = this.db.transaction(() => {
      const session = this.db
        .prepare('SELECT * FROM sessions WHERE id = ?')
        .get(sessionId) as SessionRecord | undefined;
      if (!session) throw new SessionError('Ismeretlen munkamenet.', 'session_not_found');
      if (session.status !== 'active') {
        throw new SessionError('A munkamenet már nem aktív.', 'session_inactive');
      }
      if (session.deadline_at <= now) {
        this.db
          .prepare("UPDATE sessions SET status = 'expired', closed_at = ? WHERE id = ?")
          .run(now, sessionId);
        this.db
          .prepare('UPDATE tokens SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL')
          .run(now, sessionId);
        throw new SessionError('A munkamenet határideje lejárt.', 'session_expired');
      }
      const leaseExpiresAt = Math.min(session.deadline_at, now + cfg.session.heartbeat_timeout_sec);
      this.db
        .prepare('UPDATE sessions SET lease_expires_at = ? WHERE id = ?')
        .run(leaseExpiresAt, sessionId);
      this.db
        .prepare(
          "UPDATE leases SET expires_at = ? WHERE session_id = ? AND state = 'active'"
        )
        .run(leaseExpiresAt, sessionId);
      let tokenExpiresAt = 0;
      const tokens = this.db
        .prepare('SELECT token_hash, max_expires_at FROM tokens WHERE session_id = ? AND revoked_at IS NULL')
        .all(sessionId) as Array<{ token_hash: string; max_expires_at: number }>;
      for (const t of tokens) {
        const exp = Math.min(now + cfg.token.ttl_sec, t.max_expires_at, session.deadline_at);
        this.db
          .prepare('UPDATE tokens SET expires_at = MAX(expires_at, ?) WHERE token_hash = ?')
          .run(exp, t.token_hash);
        tokenExpiresAt = Math.max(tokenExpiresAt, exp);
      }
      return { expires_at: tokenExpiresAt, lease_expires_at: leaseExpiresAt };
    });
    return tx.immediate();
  }

  closeSession(sessionId: string): void {
    const now = nowSec();
    const session = this.getSession(sessionId);
    if (!session) throw new SessionError('Ismeretlen munkamenet.', 'session_not_found');
    const tx = this.db.transaction(() => {
      this.db
        .prepare("UPDATE sessions SET status = 'closed', closed_at = ? WHERE id = ? AND status = 'active'")
        .run(now, sessionId);
      this.db
        .prepare('UPDATE tokens SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL')
        .run(now, sessionId);
    });
    tx.immediate();
    this.leases.releaseSessionLease(sessionId, 'released');
  }

  authenticateToken(token: string): TokenAuthContext | null {
    if (!token || token.length > 512) return null;
    const now = nowSec();
    const cfg = this.getConfig();
    const tokenHash = hashToken(token);
    const row = this.db
      .prepare(
        `SELECT t.*, s.id AS s_id FROM tokens t JOIN sessions s ON s.id = t.session_id
         WHERE t.token_hash = ?`
      )
      .get(tokenHash) as
      | {
          token_hash: string;
          session_id: string;
          expires_at: number;
          max_expires_at: number;
          revoked_at: number | null;
          s_id: string;
        }
      | undefined;
    if (!row) return null;
    if (row.revoked_at !== null) return null;
    const session = this.getSession(row.session_id);
    if (!session) return null;
    if (session.status !== 'active') return null;
    if (session.deadline_at <= now || session.lease_expires_at <= now) return null;
    if (row.expires_at <= now) return null;

    if (cfg.token.sliding) {
      const nextExp = Math.min(now + cfg.token.ttl_sec, row.max_expires_at, session.deadline_at);
      if (nextExp > row.expires_at) {
        this.db
          .prepare('UPDATE tokens SET expires_at = ? WHERE token_hash = ?')
          .run(nextExp, tokenHash);
      }
    }
    return { token_hash: tokenHash, session };
  }

  sweepExpired(): void {
    this.leases.sweepExpired();
  }
}
