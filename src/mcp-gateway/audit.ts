import fs from 'node:fs';
import path from 'node:path';

export interface AuditEntry {
  event: 'tool_call' | 'write_intent' | 'session' | 'config' | 'lease' | 'admin';
  job_id?: string;
  session_id?: string;
  profile?: string;
  mode?: string;
  tool?: string;
  decision?: 'allow' | 'deny' | 'error';
  result?: string;
  duration_ms?: number;
  node_id?: string | null;
  fencing?: number | null;
  artifact_path?: string | null;
  artifact_size?: number | null;
  artifact_sha256?: string | null;
  reason?: string | null;
}

/** Only whitelisted, non-secret fields are ever written to the audit log. */
const ALLOWED_KEYS: ReadonlyArray<keyof AuditEntry> = [
  'event',
  'job_id',
  'session_id',
  'profile',
  'mode',
  'tool',
  'decision',
  'result',
  'duration_ms',
  'node_id',
  'fencing',
  'artifact_path',
  'artifact_size',
  'artifact_sha256',
  'reason',
];

function cleanString(value: unknown, maxLen = 200): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).replace(/[\r\n\t\0]/g, ' ').slice(0, maxLen);
  return s;
}

function sanitizeValue(key: keyof AuditEntry, value: unknown): unknown {
  if (key === 'duration_ms') {
    return typeof value === 'number' && Number.isFinite(value)
      ? Math.max(0, Math.round(value))
      : 0;
  }
  if (key === 'fencing') {
    return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
  }
  if (key === 'artifact_size') {
    return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
  }
  if (key === 'event' || key === 'decision') return value ?? null;
  if (
    key === 'job_id' ||
    key === 'session_id' ||
    key === 'profile' ||
    key === 'mode' ||
    key === 'tool' ||
    key === 'result' ||
    key === 'node_id' ||
    key === 'artifact_path' ||
    key === 'artifact_sha256' ||
    key === 'reason'
  ) {
    return cleanString(value);
  }
  return null;
}

export class AuditLogger {
  constructor(private readonly filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    try {
      if (!fs.existsSync(filePath)) {
        fs.writeFileSync(filePath, '', { mode: 0o600 });
      }
      fs.chmodSync(filePath, 0o600);
    } catch {
      // A tényleges írási hibát az append() jelzi majd (író műveletnél elutasítás).
    }
  }

  /**
   * Appends one JSON line. Throws if the audit log is not writable.
   * Callers must never pass raw tool parameters, tokens, headers or upstream responses.
   */
  append(entry: AuditEntry): void {
    const out: Record<string, unknown> = { ts: Math.floor(Date.now() / 1000) };
    for (const key of ALLOWED_KEYS) {
      if (key in entry) {
        out[key] = sanitizeValue(key, entry[key]);
      }
    }
    const line = JSON.stringify(out) + '\n';
    const fd = fs.openSync(this.filePath, 'a', 0o600);
    try {
      fs.writeSync(fd, line);
    } finally {
      fs.closeSync(fd);
    }
  }

  appendBestEffort(entry: AuditEntry, onError?: (err: unknown) => void): void {
    try {
      this.append(entry);
    } catch (err) {
      onError?.(err);
    }
  }
}
