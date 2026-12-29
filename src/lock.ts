import fs from 'node:fs';
import path from 'node:path';

export function resolveLockPath(dataDir: string, fallbackLockFile: string, lockKey?: string): string {
  if (!lockKey) return fallbackLockFile;
  const safeKey = lockKey.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(dataDir, 'locks', `${safeKey}.lock`);
}

export async function withHeavyLock<T>(
  lockFile: string,
  onWaiting: () => void,
  fn: () => Promise<T>,
  pollMs = 1500
): Promise<T> {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  let fd: number | null = null;
  let notified = false;

  while (fd === null) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, String(process.pid), 'utf8');
    } catch {
      if (!notified) {
        notified = true;
        onWaiting();
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(lockFile);
    } catch {}
  }
}
