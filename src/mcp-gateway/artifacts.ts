import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type Database from 'better-sqlite3';
import SftpClient from 'ssh2-sftp-client';
import type { ArtifactConfig, GatewayConfig, SessionRecord } from './types.js';

export class ArtifactError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

export interface SftpStats {
  size?: number;
  isSymbolicLink?: boolean;
  isDirectory?: boolean;
  isFile?: boolean;
}

export interface SftpConnectOptions {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKey?: Buffer;
  passphrase?: string;
  host_key_check: boolean;
}

export interface SftpConnection {
  connect(opts: SftpConnectOptions): Promise<void>;
  lstat(remotePath: string): Promise<SftpStats>;
  stat(remotePath: string): Promise<SftpStats>;
  mkdir(remotePath: string, recursive?: boolean): Promise<void>;
  createReadStream(remotePath: string): NodeJS.ReadableStream;
  createWriteStream(remotePath: string): NodeJS.WritableStream;
  rename(from: string, to: string): Promise<void>;
  posixRename?(from: string, to: string): Promise<void>;
  delete(remotePath: string, notFoundOK?: boolean): Promise<void>;
  end(): Promise<void>;
}

export type SftpFactory = () => SftpConnection;

function normalizeSftpStats(st: unknown): SftpStats {
  const s = (st ?? {}) as {
    size?: number;
    isSymbolicLink?: () => boolean;
    isDirectory?: () => boolean;
    isFile?: () => boolean;
    mode?: number;
  };
  let isSymbolicLink = typeof s.isSymbolicLink === 'function' ? s.isSymbolicLink() : false;
  if (!isSymbolicLink && typeof s.mode === 'number') {
    isSymbolicLink = (s.mode & 0o170000) === 0o120000;
  }
  const isDirectory =
    typeof s.isDirectory === 'function' ? s.isDirectory() : typeof s.mode === 'number' ? (s.mode & 0o170000) === 0o040000 : false;
  const isFile =
    typeof s.isFile === 'function' ? s.isFile() : typeof s.mode === 'number' ? (s.mode & 0o170000) === 0o100000 : false;
  return { size: s.size, isSymbolicLink, isDirectory, isFile };
}

class RealSftpConnection implements SftpConnection {
  private readonly client = new SftpClient();

  async connect(opts: SftpConnectOptions): Promise<void> {
    const connectOpts: Record<string, unknown> = {
      host: opts.host,
      port: opts.port,
      username: opts.username,
    };
    if (opts.password !== undefined) connectOpts.password = opts.password;
    if (opts.privateKey !== undefined) {
      connectOpts.privateKey = opts.privateKey;
      if (opts.passphrase !== undefined) connectOpts.passphrase = opts.passphrase;
    }
    if (!opts.host_key_check) {
      connectOpts.hostVerifier = () => true;
    }
    connectOpts.retries = 0;
    await this.client.connect(connectOpts);
  }

  async lstat(remotePath: string): Promise<SftpStats> {
    const fn = (this.client as unknown as { lstat?: (p: string) => Promise<unknown> }).lstat;
    if (typeof fn === 'function') {
      return normalizeSftpStats(await fn.call(this.client, remotePath));
    }
    return normalizeSftpStats(await this.client.stat(remotePath));
  }

  async stat(remotePath: string): Promise<SftpStats> {
    return normalizeSftpStats(await this.client.stat(remotePath));
  }

  async mkdir(remotePath: string, recursive = false): Promise<void> {
    await this.client.mkdir(remotePath, recursive);
  }

  createReadStream(remotePath: string): NodeJS.ReadableStream {
    return this.client.createReadStream(remotePath) as unknown as NodeJS.ReadableStream;
  }

  createWriteStream(remotePath: string): NodeJS.WritableStream {
    return this.client.createWriteStream(remotePath, { mode: 0o600 }) as unknown as NodeJS.WritableStream;
  }

  async rename(from: string, to: string): Promise<void> {
    await this.client.rename(from, to);
  }

  async posixRename(from: string, to: string): Promise<void> {
    await this.client.posixRename(from, to);
  }

  async delete(remotePath: string, notFoundOK = true): Promise<void> {
    await this.client.delete(remotePath, notFoundOK);
  }

  async end(): Promise<void> {
    await this.client.end();
  }
}

export function defaultSftpFactory(): SftpConnection {
  return new RealSftpConnection();
}

function isNotFoundError(err: unknown): boolean {
  const e = err as { code?: number | string; message?: string };
  if (e?.code === 2 || e?.code === 'ENOENT') return true;
  return /no such file|not found/i.test(e?.message ?? String(err));
}

export function validateRelativePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ArtifactError(`${label}: nem üres relatív útvonal szükséges.`, 'invalid_path');
  }
  if (value.length > 4096) throw new ArtifactError(`${label}: túl hosszú útvonal.`, 'invalid_path');
  if (value.includes('\0')) throw new ArtifactError(`${label}: NUL karakter tilos.`, 'invalid_path');
  if (value.includes('\\')) throw new ArtifactError(`${label}: backslash tilos.`, 'invalid_path');
  if (value.startsWith('/') || path.posix.isAbsolute(value)) {
    throw new ArtifactError(`${label}: abszolút útvonal tilos.`, 'invalid_path');
  }
  const segments = value.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new ArtifactError(`${label}: érvénytelen útvonal-szegmens.`, 'invalid_path');
    }
  }
  return value;
}

function assertWithinRoot(root: string, resolved: string, label: string): void {
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (resolved !== root && !resolved.startsWith(rootWithSep)) {
    throw new ArtifactError(`${label}: útvonal a gyökéren kívülre mutat.`, 'path_escape');
  }
}

/**
 * Resolves a local relative path under root, rejecting symlinks in any component.
 * For missing components, optionally creates directories (for pull destinations).
 */
export function resolveLocalSafePath(
  root: string,
  relPath: string,
  opts: { mustExist: boolean; createParents?: boolean; expectRegularFile?: boolean }
): string {
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(root);
    const rootSt = fs.statSync(rootReal);
    if (!rootSt.isDirectory()) throw new Error('not a directory');
  } catch {
    throw new ArtifactError('A workspace gyökér nem elérhető könyvtárként.', 'invalid_workspace');
  }
  const lexical = path.resolve(rootReal, relPath);
  assertWithinRoot(rootReal, lexical, 'local path');
  const segments = relPath.split('/');
  let current = rootReal;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const next = path.join(current, seg);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(next);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (st) {
      if (st.isSymbolicLink()) {
        throw new ArtifactError('Symlink tilos az útvonalban.', 'symlink_rejected');
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw new ArtifactError('Az útvonal egyik közbenső eleme nem könyvtár.', 'invalid_path');
      }
      if (i === segments.length - 1) {
        if (opts.expectRegularFile && !st.isFile()) {
          throw new ArtifactError('A forrás nem szabályos fájl.', 'invalid_path');
        }
        if (!opts.expectRegularFile && st.isDirectory()) {
          throw new ArtifactError('A cél egy könyvtár.', 'invalid_path');
        }
      }
    } else {
      if (i < segments.length - 1) {
        if (!opts.createParents) {
          throw new ArtifactError('A cél szülőkönyvtára nem létezik.', 'invalid_path');
        }
        fs.mkdirSync(next, { mode: 0o700 });
      } else if (opts.mustExist) {
        throw new ArtifactError('A forrásfájl nem létezik.', 'not_found');
      }
    }
    current = next;
  }
  assertWithinRoot(rootReal, current, 'local path');
  return current;
}

function remoteStatOrNull(sftp: SftpConnection, remotePath: string): Promise<SftpStats | null> {
  return sftp
    .lstat(remotePath)
    .then((st) => normalizeSftpStats(st))
    .catch((err) => {
      if (isNotFoundError(err)) return null;
      throw err;
    });
}

function normalizeRemoteRoot(remoteRoot: string): string {
  const norm = path.posix.normalize(remoteRoot);
  return norm.length > 1 && norm.endsWith('/') ? norm.slice(0, -1) : norm;
}

function assertRemoteWithin(root: string, resolved: string, label: string): void {
  const prefix = root === '/' ? '/' : root + '/';
  if (resolved !== root && !resolved.startsWith(prefix)) {
    throw new ArtifactError(`${label}: útvonal a távoli gyökéren kívülre mutat.`, 'path_escape');
  }
}

export class ArtifactService {
  constructor(
    private readonly db: Database.Database,
    private readonly getConfig: () => GatewayConfig,
    private readonly sftpFactory: SftpFactory = defaultSftpFactory
  ) {}

  private resolveNodeArtifact(nodeId: string): { artifact: ArtifactConfig; nodeId: string } {
    const cfg = this.getConfig();
    const node = cfg.nodes.find((n) => n.id === nodeId);
    if (!node || !node.artifact) {
      throw new ArtifactError(`A node (${nodeId}) nem rendelkezik artifact konfigurációval.`, 'no_artifact_node');
    }
    return { artifact: node.artifact, nodeId };
  }

  private maxFileBytes(artifact: ArtifactConfig): number {
    const cfg = this.getConfig();
    return artifact.max_file_bytes ?? cfg.artifacts?.max_file_bytes ?? 256 * 1024 * 1024;
  }

  private quotaBytes(artifact: ArtifactConfig): number {
    const cfg = this.getConfig();
    return artifact.quota_bytes ?? cfg.artifacts?.quota_bytes ?? 2 * 1024 * 1024 * 1024;
  }

  getNodeUsage(nodeId: string): number {
    const r = this.db
      .prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM artifact_usage WHERE node_id = ?')
      .get(nodeId) as { total: number };
    return r.total;
  }

  private addUsage(nodeId: string, jobId: string, bytes: number): void {
    this.db
      .prepare(
        `INSERT INTO artifact_usage (node_id, job_id, bytes) VALUES (?, ?, ?)
         ON CONFLICT(node_id, job_id) DO UPDATE SET bytes = bytes + excluded.bytes`
      )
      .run(nodeId, jobId, bytes);
  }

  private async connect(artifact: ArtifactConfig, nodeId: string): Promise<SftpConnection> {
    const cfg = this.getConfig();
    const env = cfg.secrets.artifact_env[nodeId] ?? {};
    const sftp = this.sftpFactory();
    try {
      await sftp.connect({
        host: artifact.host,
        port: artifact.port ?? 22,
        username: artifact.username,
        password: artifact.password_env ? env[artifact.password_env] : undefined,
        privateKey: artifact.private_key_path
          ? fs.readFileSync(artifact.private_key_path)
          : undefined,
        passphrase: artifact.passphrase_env ? env[artifact.passphrase_env] : undefined,
        host_key_check: artifact.host_key_check !== false,
      });
    } catch (err) {
      try {
        await sftp.end();
      } catch {}
      throw new ArtifactError(
        `SFTP kapcsolódás sikertelen: ${err instanceof Error ? err.message : String(err)}`,
        'sftp_connect'
      );
    }
    return sftp;
  }

  private remoteJobRoot(artifact: ArtifactConfig, jobId: string): string {
    const root = normalizeRemoteRoot(artifact.remote_root);
    const jobRoot = path.posix.normalize(path.posix.join(root, jobId));
    assertRemoteWithin(root, jobRoot, 'remote job root');
    return jobRoot;
  }

  private async ensureRemoteJobRoot(
    sftp: SftpConnection,
    artifact: ArtifactConfig,
    jobId: string
  ): Promise<string> {
    const root = normalizeRemoteRoot(artifact.remote_root);
    const rootStat = await remoteStatOrNull(sftp, root);
    if (rootStat) {
      if (rootStat.isSymbolicLink) {
        throw new ArtifactError('A távoli artifact gyökér symlink, tilos.', 'symlink_rejected');
      }
      if (!rootStat.isDirectory) {
        throw new ArtifactError('A távoli artifact gyökér nem könyvtár.', 'invalid_path');
      }
    } else {
      await sftp.mkdir(root, true);
    }
    const jobRoot = this.remoteJobRoot(artifact, jobId);
    const jobStat = await remoteStatOrNull(sftp, jobRoot);
    if (jobStat) {
      if (jobStat.isSymbolicLink) {
        throw new ArtifactError('A távoli job gyökér symlink, tilos.', 'symlink_rejected');
      }
      if (!jobStat.isDirectory) {
        throw new ArtifactError('A távoli job gyökér nem könyvtár.', 'invalid_path');
      }
    } else {
      await sftp.mkdir(jobRoot, false);
    }
    return jobRoot;
  }

  /** Verifies a remote relative path: lexical containment, no symlinks, existing intermediates are dirs. */
  private async checkRemotePath(
    sftp: SftpConnection,
    jobRoot: string,
    relPath: string,
    opts: { createDirs?: boolean; expectFile?: boolean }
  ): Promise<{ remotePath: string; stat: SftpStats | null }> {
    const resolved = path.posix.resolve(jobRoot, relPath);
    assertRemoteWithin(jobRoot, resolved, 'remote path');
    const segments = relPath.split('/');
    let current = jobRoot;
    let finalStat: SftpStats | null = null;
    for (let i = 0; i < segments.length; i++) {
      const next = path.posix.join(current, segments[i]);
      const st = await remoteStatOrNull(sftp, next);
      if (st) {
        if (st.isSymbolicLink) {
          throw new ArtifactError('Symlink tilos a távoli útvonalban.', 'symlink_rejected');
        }
        if (i < segments.length - 1 && !st.isDirectory) {
          throw new ArtifactError('A távoli útvonal közbenső eleme nem könyvtár.', 'invalid_path');
        }
        if (i === segments.length - 1) {
          finalStat = st;
          if (opts.expectFile && !st.isFile) {
            throw new ArtifactError('A távoli cél nem szabályos fájl.', 'invalid_path');
          }
          if (!opts.expectFile && st.isDirectory) {
            throw new ArtifactError('A távoli cél könyvtár.', 'invalid_path');
          }
        }
      } else if (i < segments.length - 1) {
        if (!opts.createDirs) {
          throw new ArtifactError('A távoli cél szülőkönyvtára nem létezik.', 'invalid_path');
        }
        await sftp.mkdir(next, false);
      }
      current = next;
    }
    return { remotePath: current, stat: finalStat };
  }

  async describeLocalFile(
    workspaceDir: string,
    relPath: string,
    nodeId: string
  ): Promise<{ sha256: string; size: number }> {
    const rel = validateRelativePath(relPath, 'path');
    const { artifact } = this.resolveNodeArtifact(nodeId);
    const maxBytes = this.maxFileBytes(artifact);
    const abs = resolveLocalSafePath(workspaceDir, rel, {
      mustExist: true,
      expectRegularFile: true,
    });
    const flags =
      fs.constants.O_RDONLY | ((fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);
    const fh = await fs.promises.open(abs, flags);
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new ArtifactError('A forrás nem szabályos fájl.', 'invalid_path');
      if (st.size > maxBytes) {
        throw new ArtifactError('A forrásfájl meghaladja a méretkorlátot.', 'size_limit');
      }
      const hash = crypto.createHash('sha256');
      let total = 0;
      const reader = fh.createReadStream({ autoClose: false }) as unknown as Readable;
      await pipeline(
        reader,
        new Transform({
          transform(chunk: Buffer, _enc, cb) {
            total += chunk.length;
            if (total > maxBytes) {
              cb(new ArtifactError('A forrásfájl meghaladja a méretkorlátot.', 'size_limit'));
              return;
            }
            hash.update(chunk);
            cb();
          },
        }),
        new Writable({
          write(_chunk, _enc, cb) {
            cb();
          },
        })
      );
      return { sha256: hash.digest('hex'), size: total };
    } finally {
      try {
        await fh.close();
      } catch {}
    }
  }

  async remoteMatches(
    nodeId: string,
    jobId: string,
    artifactPath: string,
    expectedSha256: string,
    expectedSize: number
  ): Promise<boolean> {
    const { artifact } = this.resolveNodeArtifact(nodeId);
    const rel = validateRelativePath(artifactPath, 'artifact_path');
    const sftp = await this.connect(artifact, nodeId);
    try {
      const jobRoot = await this.ensureRemoteJobRoot(sftp, artifact, jobId);
      const { remotePath, stat } = await this.checkRemotePath(sftp, jobRoot, rel, {
        createDirs: false,
        expectFile: true,
      });
      if (!stat) return false;
      const max = this.maxFileBytes(artifact);
      const hash = crypto.createHash('sha256');
      let total = 0;
      const reader = sftp.createReadStream(remotePath);
      await pipeline(
        reader as Readable,
        new Transform({
          transform(chunk: Buffer, _enc, cb) {
            total += chunk.length;
            if (total > max) {
              cb(new ArtifactError('A távoli fájl meghaladja a méretkorlátot.', 'size_limit'));
              return;
            }
            hash.update(chunk);
            cb();
          },
        }),
        new Writable({
          write(_chunk, _enc, cb) {
            cb();
          },
        })
      );
      return total === expectedSize && hash.digest('hex') === expectedSha256;
    } catch (err) {
      if (err instanceof ArtifactError && err.code === 'symlink_rejected') throw err;
      return false;
    } finally {
      try {
        await sftp.end();
      } catch {}
    }
  }

  async push(
    session: SessionRecord,
    nodeId: string,
    args: Record<string, unknown>
  ): Promise<{ path: string; artifact_path: string; size: number; sha256: string }> {
    const relSource = validateRelativePath(args.path, 'path');
    const relDest = validateRelativePath(
      args.artifact_path === undefined ? relSource : args.artifact_path,
      'artifact_path'
    );
    const expectedSha =
      typeof args.expected_sha256 === 'string' ? args.expected_sha256.toLowerCase() : undefined;
    if (expectedSha !== undefined && !/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new ArtifactError('expected_sha256: 64 hex karakter szükséges.', 'invalid_argument');
    }
    const expectedSize =
      args.expected_size === undefined ? undefined : Number(args.expected_size);
    if (expectedSize !== undefined && (!Number.isInteger(expectedSize) || expectedSize < 0)) {
      throw new ArtifactError('expected_size: nem negatív egész szám szükséges.', 'invalid_argument');
    }
    const { artifact } = this.resolveNodeArtifact(nodeId);
    const maxBytes = this.maxFileBytes(artifact);
    const quota = this.quotaBytes(artifact);
    const sourcePath = resolveLocalSafePath(session.workspace_dir, relSource, {
      mustExist: true,
      expectRegularFile: true,
    });

    let fh: fs.promises.FileHandle | undefined;
    const sftp = await this.connect(artifact, nodeId);
    let remoteTmp: string | undefined;
    let streamReader: Readable | undefined;
    let streamWriter: Writable | undefined;
    try {
      const flags =
        fs.constants.O_RDONLY | ((fs.constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);
      fh = await fs.promises.open(sourcePath, flags);
      const st = await fh.stat();
      if (!st.isFile()) throw new ArtifactError('A forrás nem szabályos fájl.', 'invalid_path');
      if (st.size > maxBytes) {
        throw new ArtifactError('A forrásfájl meghaladja a méretkorlátot.', 'size_limit');
      }

      const jobRoot = await this.ensureRemoteJobRoot(sftp, artifact, session.job_id);
      const { remotePath } = await this.checkRemotePath(sftp, jobRoot, relDest, {
        createDirs: true,
        expectFile: false,
      });
      const parent = path.posix.dirname(remotePath);
      const base = path.posix.basename(remotePath);
      remoteTmp = path.posix.join(
        parent,
        `.${base}.forgebot-tmp-${crypto.randomBytes(8).toString('hex')}`
      );

      const hash = crypto.createHash('sha256');
      let total = 0;
      const hashTransform = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          total += chunk.length;
          if (total > maxBytes) {
            cb(new ArtifactError('A fájl átvitele közben meghaladta a méretkorlátot.', 'size_limit'));
            return;
          }
          hash.update(chunk);
          cb(null, chunk);
        },
      });
      streamReader = fh.createReadStream({ autoClose: false }) as unknown as Readable;
      streamWriter = sftp.createWriteStream(remoteTmp) as unknown as Writable;
      await pipeline(streamReader, hashTransform, streamWriter);

      const sha256 = hash.digest('hex');
      if (expectedSha && sha256 !== expectedSha) {
        throw new ArtifactError('A fájl hash-e nem egyezik az expected_sha256 értékkel.', 'hash_mismatch');
      }
      if (expectedSize !== undefined && total !== expectedSize) {
        throw new ArtifactError('A fájl mérete nem egyezik az expected_size értékkel.', 'size_mismatch');
      }
      const remoteStat = normalizeSftpStats(await sftp.stat(remoteTmp));
      if (typeof remoteStat.size === 'number' && remoteStat.size !== total) {
        throw new ArtifactError('A feltöltött ideiglenes fájl mérete eltér a számított mérettől.', 'size_mismatch');
      }
      const used = this.getNodeUsage(nodeId);
      if (used + total > quota) {
        throw new ArtifactError('A node artifact kvótája túllépve.', 'quota_exceeded');
      }
      if (sftp.posixRename) {
        await sftp.posixRename(remoteTmp, remotePath);
      } else {
        await sftp.rename(remoteTmp, remotePath);
      }
      remoteTmp = undefined;
      this.addUsage(nodeId, session.job_id, total);
      return { path: relSource, artifact_path: relDest, size: total, sha256 };
    } catch (err) {
      throw err;
    } finally {
      try {
        fh?.close();
      } catch {}
      if (remoteTmp) {
        try {
          await sftp.delete(remoteTmp, true);
        } catch {}
      }
      try {
        await sftp.end();
      } catch {}
    }
  }

  async pull(
    session: SessionRecord,
    nodeId: string,
    args: Record<string, unknown>
  ): Promise<{ path: string; artifact_path: string; size: number; sha256: string }> {
    const relArtifact = validateRelativePath(args.artifact_path, 'artifact_path');
    const relDest = validateRelativePath(args.path, 'path');
    const expectedSha =
      typeof args.expected_sha256 === 'string' ? args.expected_sha256.toLowerCase() : undefined;
    if (expectedSha !== undefined && !/^[0-9a-f]{64}$/.test(expectedSha)) {
      throw new ArtifactError('expected_sha256: 64 hex karakter szükséges.', 'invalid_argument');
    }
    const expectedSize =
      args.expected_size === undefined ? undefined : Number(args.expected_size);
    if (expectedSize !== undefined && (!Number.isInteger(expectedSize) || expectedSize < 0)) {
      throw new ArtifactError('expected_size: nem negatív egész szám szükséges.', 'invalid_argument');
    }
    const { artifact } = this.resolveNodeArtifact(nodeId);
    const maxBytes = this.maxFileBytes(artifact);
    const destPath = resolveLocalSafePath(session.workspace_dir, relDest, {
      mustExist: false,
      createParents: true,
      expectRegularFile: false,
    });
    const destStat = await fs.promises.lstat(destPath).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    if (destStat?.isSymbolicLink()) {
      throw new ArtifactError('A cél symlink, tilos.', 'symlink_rejected');
    }
    if (destStat?.isDirectory()) {
      throw new ArtifactError('A cél egy könyvtár.', 'invalid_path');
    }

    const sftp = await this.connect(artifact, nodeId);
    const parent = path.dirname(destPath);
    const tempPath = path.join(
      parent,
      `.${path.basename(destPath)}.forgebot-tmp-${crypto.randomBytes(8).toString('hex')}`
    );
    let tempCreated = false;
    try {
      const jobRoot = await this.ensureRemoteJobRoot(sftp, artifact, session.job_id);
      const { remotePath, stat } = await this.checkRemotePath(sftp, jobRoot, relArtifact, {
        createDirs: false,
        expectFile: true,
      });
      if (!stat) throw new ArtifactError('A távoli artifact fájl nem található.', 'not_found');

      const hash = crypto.createHash('sha256');
      let total = 0;
      const hashTransform = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          total += chunk.length;
          if (total > maxBytes) {
            cb(new ArtifactError('A letöltendő fájl meghaladja a méretkorlátot.', 'size_limit'));
            return;
          }
          hash.update(chunk);
          cb(null, chunk);
        },
      });
      const writer = fs.createWriteStream(tempPath, { flags: 'wx', mode: 0o600 });
      tempCreated = true;
      await pipeline(sftp.createReadStream(remotePath) as Readable, hashTransform, writer);
      const sha256 = hash.digest('hex');
      if (expectedSha && sha256 !== expectedSha) {
        throw new ArtifactError('A letöltött fájl hash-e nem egyezik az elvárttal.', 'hash_mismatch');
      }
      if (expectedSize !== undefined && total !== expectedSize) {
        throw new ArtifactError('A letöltött fájl mérete nem egyezik az elvárttal.', 'size_mismatch');
      }
      await fs.promises.rename(tempPath, destPath);
      tempCreated = false;
      return { path: relDest, artifact_path: relArtifact, size: total, sha256 };
    } finally {
      if (tempCreated) {
        try {
          await fs.promises.unlink(tempPath);
        } catch {}
      }
      try {
        await sftp.end();
      } catch {}
    }
  }
}
