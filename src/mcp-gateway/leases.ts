import type Database from 'better-sqlite3';
import type { GatewayConfig, LeaseRecord, SessionRecord } from './types.js';

export class LeaseError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

export class LeaseService {
  constructor(
    private readonly db: Database.Database,
    private readonly getConfig: () => GatewayConfig
  ) {
    for (const node of getConfig().nodes) {
      this.ensureNodeState(node.id);
    }
  }

  ensureNodeState(nodeId: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO node_state (node_id) VALUES (?)')
      .run(nodeId);
  }

  getNodeState(nodeId: string): {
    node_id: string;
    fencing_counter: number;
    quarantined: number;
    quarantine_reason: string | null;
    write_blocked: number;
    write_block_reason: string | null;
  } {
    this.ensureNodeState(nodeId);
    return this.db
      .prepare('SELECT * FROM node_state WHERE node_id = ?')
      .get(nodeId) as {
      node_id: string;
      fencing_counter: number;
      quarantined: number;
      quarantine_reason: string | null;
      write_blocked: number;
      write_block_reason: string | null;
    };
  }

  isNodeQuarantined(nodeId: string): boolean {
    const st = this.getNodeState(nodeId);
    return st.quarantined === 1 || st.write_blocked === 1;
  }

  getActiveLeaseForSession(sessionId: string): LeaseRecord | undefined {
    return this.db
      .prepare("SELECT * FROM leases WHERE session_id = ? AND state = 'active'")
      .get(sessionId) as LeaseRecord | undefined;
  }

  getActiveLeasesForNode(nodeId: string): LeaseRecord[] {
    return this.db
      .prepare("SELECT * FROM leases WHERE node_id = ? AND state = 'active'")
      .all(nodeId) as LeaseRecord[];
  }

  /**
   * Acquires (or returns the pinned) Blender lease for a session.
   * Node selection is pinned for the lifetime of the session; it never silently
   * moves to another node. Runs in a BEGIN IMMEDIATE transaction with unique
   * constraints on active (node, slot) assignments.
   */
  acquireForSession(sessionId: string, jobId: string, capability = 'blender'): LeaseRecord {
    const tx = this.db.transaction(() => {
      const now = nowSec();
      const session = this.db
        .prepare('SELECT * FROM sessions WHERE id = ?')
        .get(sessionId) as SessionRecord | undefined;
      if (!session) throw new LeaseError('Ismeretlen munkamenet.', 'session_not_found');
      if (session.status !== 'active') {
        throw new LeaseError('A munkamenet már lejárt vagy le zárt.', 'session_inactive');
      }
      if (session.deadline_at <= now || session.lease_expires_at <= now) {
        throw new LeaseError('A munkamenet lejárt.', 'session_expired');
      }

      const existing = this.db
        .prepare("SELECT * FROM leases WHERE session_id = ? AND state = 'active'")
        .get(sessionId) as LeaseRecord | undefined;
      if (existing) {
        const node = this.getConfig().nodes.find((n) => n.id === existing.node_id);
        if (!node || !node.capabilities.includes(capability)) {
          throw new LeaseError(
            `A rögzített node (${existing.node_id}) már nem elérhető a szükséges képességgel; nincs automatikus átirányítás.`,
            'pinned_node_unavailable'
          );
        }
        if (this.isNodeQuarantined(existing.node_id)) {
          throw new LeaseError(
            `A node (${existing.node_id}) karanténban van, művelet nem indítható.`,
            'node_quarantined'
          );
        }
        return existing;
      }

      const config = this.getConfig();
      let candidates: GatewayConfig['nodes'];
      if (session.node_id) {
        // A session korábban már node-hoz volt rögzítve: nem válthatunk másikra.
        const pinned = config.nodes.find((n) => n.id === session.node_id);
        if (!pinned || !pinned.capabilities.includes(capability)) {
          throw new LeaseError(
            `A munkamenethez rögzített node (${session.node_id}) már nem alkalmas; nincs automatikus átirányítás.`,
            'pinned_node_unavailable'
          );
        }
        candidates = [pinned];
      } else {
        candidates = config.nodes.filter((n) => n.capabilities.includes(capability));
      }

      for (const node of candidates) {
        this.ensureNodeState(node.id);
        const state = this.getNodeState(node.id);
        if (state.quarantined === 1 || state.write_blocked === 1) continue;
        const capacity = node.capacity ?? 1;
        const busy = new Set(
          (
            this.db
              .prepare("SELECT slot FROM leases WHERE node_id = ? AND state = 'active'")
              .all(node.id) as Array<{ slot: number }>
          ).map((r) => r.slot)
        );
        let freeSlot = -1;
        for (let slot = 0; slot < capacity; slot++) {
          if (!busy.has(slot)) {
            freeSlot = slot;
            break;
          }
        }
        if (freeSlot === -1) continue;

        const nextFencing = state.fencing_counter + 1;
        this.db
          .prepare('UPDATE node_state SET fencing_counter = ? WHERE node_id = ?')
          .run(nextFencing, node.id);
        const expiresAt = Math.min(session.deadline_at, session.lease_expires_at);
        const info = this.db
          .prepare(
            `INSERT INTO leases (node_id, slot, session_id, job_id, fencing, state, acquired_at, expires_at)
             VALUES (?, ?, ?, ?, ?, 'active', ?, ?)`
          )
          .run(node.id, freeSlot, sessionId, jobId, nextFencing, now, expiresAt);
        this.db
          .prepare('UPDATE sessions SET node_id = ?, node_fencing = ? WHERE id = ?')
          .run(node.id, nextFencing, sessionId);
        return this.db
          .prepare('SELECT * FROM leases WHERE id = ?')
          .get(Number(info.lastInsertRowid)) as LeaseRecord;
      }

      throw new LeaseError(
        `Nincs szabad ${capability} kapacitás elérhető node-on.`,
        'no_capacity'
      );
    });
    return tx.immediate();
  }

  extendLease(sessionId: string, expiresAt: number): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE leases SET expires_at = ? WHERE session_id = ? AND state = 'active'"
        )
        .run(expiresAt, sessionId);
    });
    tx.immediate();
  }

  private quarantineNodeUnsafe(nodeId: string, reason: string, now: number): void {
    this.ensureNodeState(nodeId);
    this.db
      .prepare(
        `UPDATE node_state
         SET quarantined = 1, quarantine_reason = ?, quarantined_at = ?,
             write_blocked = 1, write_block_reason = ?, write_blocked_at = ?
         WHERE node_id = ?`
      )
      .run(reason, now, reason, now, nodeId);
    this.db
      .prepare(
        "UPDATE leases SET state = 'quarantined', released_at = ? WHERE node_id = ? AND state = 'active'"
      )
      .run(now, nodeId);
  }

  quarantineNode(nodeId: string, reason: string): void {
    const now = nowSec();
    const tx = this.db.transaction(() => {
      this.quarantineNodeUnsafe(nodeId, reason, now);
    });
    tx.immediate();
  }

  blockWrites(nodeId: string, reason: string): void {
    const now = nowSec();
    this.ensureNodeState(nodeId);
    this.db
      .prepare(
        `UPDATE node_state
         SET write_blocked = 1, write_block_reason = ?, write_blocked_at = ?
         WHERE node_id = ?`
      )
      .run(reason, now, nodeId);
  }

  clearQuarantine(nodeId: string): void {
    const now = nowSec();
    const tx = this.db.transaction(() => {
      this.ensureNodeState(nodeId);
      this.db
        .prepare(
          `UPDATE node_state
           SET quarantined = 0, quarantine_reason = NULL, quarantined_at = NULL,
               write_blocked = 0, write_block_reason = NULL, write_blocked_at = NULL
           WHERE node_id = ?`
        )
        .run(nodeId);
      this.db
        .prepare(
          "UPDATE leases SET state = 'expired', released_at = ? WHERE node_id = ? AND state = 'quarantined'"
        )
        .run(now, nodeId);
      // Az operátori ellenőrzés lezárja a bizonytalan kimenetű írásokat, így a
      // node a következő lease lejáratakor nem kerül újra karanténba.
      this.db
        .prepare(
          "UPDATE ops SET state = 'resolved', error_kind = COALESCE(error_kind, 'operator_verified'), updated_at = ? WHERE node_id = ? AND state = 'unknown'"
        )
        .run(now, nodeId);
    });
    tx.immediate();
  }

  releaseSessionLease(sessionId: string, targetState: 'released' | 'quarantined' | 'expired'): void {
    const now = nowSec();
    const tx = this.db.transaction(() => {
      const lease = this.db
        .prepare("SELECT * FROM leases WHERE session_id = ? AND state = 'active'")
        .get(sessionId) as LeaseRecord | undefined;
      if (!lease) return;
      const unresolved = this.db
        .prepare(
          "SELECT COUNT(*) AS c FROM ops WHERE node_id = ? AND state IN ('pending', 'running', 'unknown')"
        )
        .get(lease.node_id) as { c: number };
      if (unresolved.c > 0) {
        this.quarantineNodeUnsafe(lease.node_id, 'lease_release_with_unresolved_write', now);
        return;
      }
      this.db
        .prepare('UPDATE leases SET state = ?, released_at = ? WHERE id = ?')
        .run(targetState, now, lease.id);
    });
    tx.immediate();
  }

  /** Releases or quarantines expired leases and expires stale sessions. */
  sweepExpired(now = nowSec()): void {
    const tx = this.db.transaction(() => {
      const expiredLeases = this.db
        .prepare(
          `SELECT l.*, s.status AS session_status, s.lease_expires_at AS session_lease_expires_at,
                  s.deadline_at AS session_deadline_at
           FROM leases l JOIN sessions s ON s.id = l.session_id
           WHERE l.state = 'active'
             AND (l.expires_at <= ? OR s.lease_expires_at <= ? OR s.deadline_at <= ?
                  OR s.status != 'active')`
        )
        .all(now, now, now) as Array<
        LeaseRecord & {
          session_status: string;
          session_lease_expires_at: number;
          session_deadline_at: number;
        }
      >;
      for (const lease of expiredLeases) {
        const unresolved = this.db
          .prepare(
            "SELECT COUNT(*) AS c FROM ops WHERE node_id = ? AND state IN ('pending', 'running', 'unknown')"
          )
          .get(lease.node_id) as { c: number };
        if (unresolved.c > 0) {
          this.quarantineNodeUnsafe(lease.node_id, 'lease_expired_with_unresolved_write', now);
        } else {
          this.db
            .prepare("UPDATE leases SET state = 'expired', released_at = ? WHERE id = ?")
            .run(now, lease.id);
        }
      }
      const staleSessions = this.db
        .prepare(
          "SELECT id FROM sessions WHERE status = 'active' AND (lease_expires_at <= ? OR deadline_at <= ?)"
        )
        .all(now, now) as Array<{ id: string }>;
      for (const s of staleSessions) {
        this.db
          .prepare("UPDATE sessions SET status = 'expired', closed_at = ? WHERE id = ?")
          .run(now, s.id);
        this.db
          .prepare('UPDATE tokens SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL')
          .run(now, s.id);
      }
    });
    tx.immediate();
  }
}
