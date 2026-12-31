import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { loadGatewayConfig } from '../dist/mcp-gateway/config.js';
import { openGatewayDb } from '../dist/mcp-gateway/db.js';
import { ArtifactService } from '../dist/mcp-gateway/artifacts.js';
import { tempDir, writeEnvFile, makeGatewayFiles } from './helpers.mjs';

function createFakeSftp() {
  // path -> { kind: 'file' | 'dir' | 'symlink', data?: Buffer }
  const entries = new Map();
  entries.set('/', { kind: 'dir' });
  let abortWrites = 0;
  let abortReads = 0;
  let renames = 0;
  let connectCalls = 0;

  const notFound = () => Object.assign(new Error('No such file'), { code: 2 });
  const normalize = (p) => path.posix.normalize(p);
  const parentOf = (p) => path.posix.dirname(p);
  const ensureParents = (p) => {
    const parts = normalize(p).split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur += '/' + parts[i];
      if (!entries.has(cur)) entries.set(cur, { kind: 'dir' });
    }
  };
  const stats = (p) => {
    const e = entries.get(normalize(p));
    if (!e) throw notFound();
    return {
      size: e.kind === 'file' ? e.data.length : 0,
      isSymbolicLink: () => e.kind === 'symlink',
      isDirectory: () => e.kind === 'dir',
      isFile: () => e.kind === 'file',
      mode: e.kind === 'file' ? 0o100600 : e.kind === 'dir' ? 0o040700 : 0o120777,
    };
  };
  const api = {
    connect: async () => {
      connectCalls++;
    },
    lstat: async (p) => stats(p),
    stat: async (p) => stats(p),
    mkdir: async (p, recursive = false) => {
      const n = normalize(p);
      if (entries.has(n)) {
        if (entries.get(n).kind !== 'dir') throw Object.assign(new Error('exists'), { code: 4 });
        return;
      }
      if (recursive) {
        ensureParents(n);
        entries.set(n, { kind: 'dir' });
      } else {
        const parent = parentOf(n);
        if (!entries.has(parent) || entries.get(parent).kind !== 'dir') throw notFound();
        entries.set(n, { kind: 'dir' });
      }
    },
    createReadStream: (p) => {
      const e = entries.get(normalize(p));
      if (!e || e.kind !== 'file') throw notFound();
      const data = e.data;
      let sent = false;
      return new Readable({
        read() {
          if (sent) return;
          sent = true;
          if (abortReads > 0 && data.length > 1) {
            abortReads--;
            this.push(data.subarray(0, Math.max(1, Math.floor(data.length / 2))));
            this.destroy(new Error('simulated read abort'));
            return;
          }
          this.push(data);
          this.push(null);
        },
      });
    },
    createWriteStream: (p) => {
      const n = normalize(p);
      const chunks = [];
      let failed = false;
      return new Writable({
        write(chunk, _enc, cb) {
          if (!failed && abortWrites > 0) {
            abortWrites--;
            failed = true;
            chunks.push(Buffer.from(chunk));
            entries.set(n, { kind: 'file', data: Buffer.concat(chunks) });
            cb(new Error('simulated write abort'));
            return;
          }
          chunks.push(Buffer.from(chunk));
          entries.set(n, { kind: 'file', data: Buffer.concat(chunks) });
          cb();
        },
        final(cb) {
          if (!failed) entries.set(n, { kind: 'file', data: Buffer.concat(chunks) });
          cb();
        },
      });
    },
    rename: async (from, to) => {
      const f = entries.get(normalize(from));
      if (!f) throw notFound();
      entries.delete(normalize(from));
      entries.set(normalize(to), f);
      renames++;
    },
    posixRename: async (from, to) => {
      const f = entries.get(normalize(from));
      if (!f) throw notFound();
      entries.delete(normalize(from));
      entries.set(normalize(to), f);
      renames++;
    },
    delete: async (p, notFoundOK = true) => {
      const n = normalize(p);
      if (!entries.has(n)) {
        if (notFoundOK) return;
        throw notFound();
      }
      entries.delete(n);
    },
    end: async () => {},
  };
  return {
    api,
    entries,
    setAbortWrites(n) {
      abortWrites = n;
    },
    setAbortReads(n) {
      abortReads = n;
    },
    getRenames: () => renames,
    getConnectCalls: () => connectCalls,
    read(p) {
      const e = entries.get(normalize(p));
      return e?.data?.toString('utf8');
    },
  };
}

async function setupArtifacts(overrides = {}) {
  const dir = tempDir();
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const envFile = writeEnvFile(path.join(dir, 'sftp.env'), { SFTP_PASSWORD: 'sftp-secret-value' });
  const files = await makeGatewayFiles(dir, {
    nodes: [
      {
        id: 'art-01',
        capabilities: ['artifacts'],
        artifact: {
          host: 'fake-sftp',
          username: 'artifact-user',
          env_file: envFile,
          password_env: 'SFTP_PASSWORD',
          remote_root: '/srv/artifacts',
          max_file_bytes: overrides.max_file_bytes ?? 1000,
          quota_bytes: overrides.quota_bytes ?? 2000,
        },
      },
    ],
  });
  const cfg = loadGatewayConfig(files.configPath);
  const db = openGatewayDb(cfg.state_dir);
  const fake = createFakeSftp();
  const service = new ArtifactService(db, () => cfg, () => fake.api);
  const session = {
    id: 'ses_art',
    job_id: 'job_art_1',
    profile: 'p1',
    mode: 'pr',
    workspace_dir: workspace,
    created_at: 0,
    deadline_at: 9999999999,
    lease_expires_at: 9999999999,
    closed_at: null,
    status: 'active',
    node_id: null,
    node_fencing: null,
  };
  return { dir, workspace, envFile, files, cfg, db, fake, service, session };
}

function writeLocal(workspace, rel, content) {
  const p = path.join(workspace, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

test('artifact path traversal, absolute paths, NUL and backslash are rejected', async () => {
  const ctx = await setupArtifacts();
  try {
    for (const bad of [
      '../secret',
      '/etc/passwd',
      'a/../../b',
      'a//b',
      './a',
      'a\0b',
      'a\\b',
      '',
    ]) {
      await assert.rejects(
        () => ctx.service.push(ctx.session, 'art-01', { path: bad, idempotency_key: 'k' }),
        (e) => e.code === 'invalid_path',
        `push path=${JSON.stringify(bad)}`
      );
      await assert.rejects(
        () => ctx.service.pull(ctx.session, 'art-01', { artifact_path: bad, path: 'out.txt' }),
        (e) => e.code === 'invalid_path',
        `pull artifact_path=${JSON.stringify(bad)}`
      );
    }
    writeLocal(ctx.workspace, 'ok.txt', 'data');
    await assert.rejects(
      () => ctx.service.push(ctx.session, 'art-01', { path: 'ok.txt', artifact_path: '../escape', idempotency_key: 'k' }),
      (e) => e.code === 'invalid_path'
    );
    assert.equal(ctx.fake.getConnectCalls(), 0, 'no SFTP connection for rejected paths');
  } finally {
    ctx.db.close();
  }
});

test('symlinks in local or remote paths are rejected', async () => {
  const ctx = await setupArtifacts();
  try {
    const secret = path.join(ctx.dir, 'outside-secret.txt');
    fs.writeFileSync(secret, 'top secret');
    fs.symlinkSync(secret, path.join(ctx.workspace, 'link.txt'));
    fs.mkdirSync(path.join(ctx.dir, 'outside-dir'));
    fs.writeFileSync(path.join(ctx.dir, 'outside-dir', 'x.txt'), 'x');
    fs.symlinkSync(path.join(ctx.dir, 'outside-dir'), path.join(ctx.workspace, 'linkdir'));

    await assert.rejects(
      () => ctx.service.push(ctx.session, 'art-01', { path: 'link.txt', idempotency_key: 'k' }),
      (e) => e.code === 'symlink_rejected'
    );
    await assert.rejects(
      () => ctx.service.push(ctx.session, 'art-01', { path: 'linkdir/x.txt', idempotency_key: 'k' }),
      (e) => e.code === 'symlink_rejected'
    );

    // Remote symlink at destination and in an intermediate directory.
    for (const dir of ['/srv', '/srv/artifacts', '/srv/artifacts/job_art_1']) {
      ctx.fake.entries.set(dir, { kind: 'dir' });
    }
    ctx.fake.entries.set('/srv/artifacts/job_art_1/evil', { kind: 'symlink' });
    ctx.fake.entries.set('/srv/artifacts/job_art_1/evil-dir', { kind: 'symlink' });
    await assert.rejects(
      () => ctx.service.pull(ctx.session, 'art-01', { artifact_path: 'evil', path: 'out.txt' }),
      (e) => e.code === 'symlink_rejected'
    );
    await assert.rejects(
      () => ctx.service.pull(ctx.session, 'art-01', { artifact_path: 'evil-dir/file.txt', path: 'out.txt' }),
      (e) => e.code === 'symlink_rejected'
    );
    await assert.rejects(
      () => ctx.service.push(ctx.session, 'art-01', { path: 'link.txt', artifact_path: 'evil', idempotency_key: 'k' }),
      (e) => e.code === 'symlink_rejected' || e.code === 'invalid_path'
    );
  } finally {
    ctx.db.close();
  }
});

test('size and hash mismatches abort without leaving approved or temp files', async () => {
  const ctx = await setupArtifacts();
  try {
    writeLocal(ctx.workspace, 'file.bin', 'hello-world');
    const goodHash = sha256('hello-world');
    const dest = '/srv/artifacts/job_art_1/file.bin';

    await assert.rejects(
      () =>
        ctx.service.push(ctx.session, 'art-01', {
          path: 'file.bin',
          expected_sha256: '0'.repeat(64),
          idempotency_key: 'k1',
        }),
      (e) => e.code === 'hash_mismatch'
    );
    assert.equal(ctx.fake.entries.has(dest), false);
    assert.ok(![...ctx.fake.entries.keys()].some((k) => k.includes('forgebot-tmp')));

    await assert.rejects(
      () =>
        ctx.service.push(ctx.session, 'art-01', {
          path: 'file.bin',
          expected_size: 5,
          idempotency_key: 'k2',
        }),
      (e) => e.code === 'size_mismatch'
    );
    assert.equal(ctx.fake.entries.has(dest), false);

    // Prepare a good remote file, then test pull mismatches.
    const pushed = await ctx.service.push(ctx.session, 'art-01', {
      path: 'file.bin',
      expected_sha256: goodHash,
      expected_size: 11,
      idempotency_key: 'k3',
    });
    assert.equal(pushed.size, 11);
    assert.equal(pushed.sha256, goodHash);

    await assert.rejects(
      () =>
        ctx.service.pull(ctx.session, 'art-01', {
          artifact_path: 'file.bin',
          path: 'pulled.txt',
          expected_sha256: 'f'.repeat(64),
        }),
      (e) => e.code === 'hash_mismatch'
    );
    assert.equal(fs.existsSync(path.join(ctx.workspace, 'pulled.txt')), false);
    assert.ok(!fs.readdirSync(ctx.workspace).some((f) => f.includes('forgebot-tmp')));

    await assert.rejects(
      () =>
        ctx.service.pull(ctx.session, 'art-01', {
          artifact_path: 'file.bin',
          path: 'pulled.txt',
          expected_size: 999,
        }),
      (e) => e.code === 'size_mismatch'
    );
    assert.equal(fs.existsSync(path.join(ctx.workspace, 'pulled.txt')), false);

    const usage = ctx.service.getNodeUsage('art-01');
    assert.equal(usage, 11, 'failed pushes must not consume quota');
  } finally {
    ctx.db.close();
  }
});

test('interrupted transfers clean up remote and local temporary files', async () => {
  const ctx = await setupArtifacts();
  try {
    writeLocal(ctx.workspace, 'abort.bin', 'abcdefghijklmnopqrstuvwxyz');
    ctx.fake.setAbortWrites(1);
    await assert.rejects(
      () => ctx.service.push(ctx.session, 'art-01', { path: 'abort.bin', idempotency_key: 'k' }),
      /simulated write abort/
    );
    assert.equal(ctx.fake.entries.has('/srv/artifacts/job_art_1/abort.bin'), false);
    assert.ok(![...ctx.fake.entries.keys()].some((k) => k.includes('forgebot-tmp')));
    assert.equal(ctx.service.getNodeUsage('art-01'), 0);

    ctx.fake.setAbortWrites(0);
    await ctx.service.push(ctx.session, 'art-01', { path: 'abort.bin', idempotency_key: 'k-ok' });
    ctx.fake.setAbortReads(1);
    await assert.rejects(
      () => ctx.service.pull(ctx.session, 'art-01', { artifact_path: 'abort.bin', path: 'downloaded.bin' }),
      /simulated read abort/
    );
    assert.equal(fs.existsSync(path.join(ctx.workspace, 'downloaded.bin')), false);
    assert.ok(!fs.readdirSync(ctx.workspace).some((f) => f.includes('forgebot-tmp')));
  } finally {
    ctx.db.close();
  }
});

test('quota and max file size limits are enforced', async () => {
  const ctx = await setupArtifacts({ max_file_bytes: 50, quota_bytes: 70 });
  try {
    writeLocal(ctx.workspace, 'too-big.bin', 'x'.repeat(51));
    await assert.rejects(
      () => ctx.service.push(ctx.session, 'art-01', { path: 'too-big.bin', idempotency_key: 'k1' }),
      (e) => e.code === 'size_limit'
    );
    assert.equal(ctx.fake.entries.has('/srv/artifacts/job_art_1/too-big.bin'), false);

    writeLocal(ctx.workspace, 'a.bin', 'a'.repeat(40));
    writeLocal(ctx.workspace, 'b.bin', 'b'.repeat(40));
    await ctx.service.push(ctx.session, 'art-01', { path: 'a.bin', idempotency_key: 'k2' });
    await assert.rejects(
      () => ctx.service.push(ctx.session, 'art-01', { path: 'b.bin', idempotency_key: 'k3' }),
      (e) => e.code === 'quota_exceeded'
    );
    assert.equal(ctx.fake.entries.has('/srv/artifacts/job_art_1/b.bin'), false);
    assert.equal(ctx.service.getNodeUsage('art-01'), 40);
  } finally {
    ctx.db.close();
  }
});

test('push and pull transfer atomically, compute hashes, and remoteMatches reconciles content', async () => {
  const ctx = await setupArtifacts();
  try {
    writeLocal(ctx.workspace, 'src/model.txt', 'model-data-123');
    const pushed = await ctx.service.push(ctx.session, 'art-01', {
      path: 'src/model.txt',
      artifact_path: 'out/model.txt',
      idempotency_key: 'k',
    });
    assert.equal(pushed.size, Buffer.byteLength('model-data-123'));
    assert.equal(pushed.sha256, sha256('model-data-123'));
    assert.equal(ctx.fake.read('/srv/artifacts/job_art_1/out/model.txt'), 'model-data-123');
    assert.ok(ctx.fake.getRenames() >= 1);
    assert.ok(![...ctx.fake.entries.keys()].some((k) => k.includes('forgebot-tmp')));

    assert.equal(
      await ctx.service.remoteMatches(
        'art-01',
        'job_art_1',
        'out/model.txt',
        pushed.sha256,
        pushed.size
      ),
      true
    );
    assert.equal(
      await ctx.service.remoteMatches(
        'art-01',
        'job_art_1',
        'out/model.txt',
        '0'.repeat(64),
        pushed.size
      ),
      false
    );
    assert.equal(
      await ctx.service.remoteMatches('art-01', 'job_art_1', 'out/missing.txt', pushed.sha256, pushed.size),
      false
    );

    const pulled = await ctx.service.pull(ctx.session, 'art-01', {
      artifact_path: 'out/model.txt',
      path: 'restored/nested/model.txt',
      expected_sha256: pushed.sha256,
      expected_size: pushed.size,
    });
    assert.equal(pulled.sha256, pushed.sha256);
    assert.equal(
      fs.readFileSync(path.join(ctx.workspace, 'restored/nested/model.txt'), 'utf8'),
      'model-data-123'
    );
    assert.ok(!fs.readdirSync(path.join(ctx.workspace, 'restored/nested')).some((f) => f.includes('forgebot-tmp')));
  } finally {
    ctx.db.close();
  }
});
