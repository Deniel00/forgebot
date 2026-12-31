import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadGatewayConfig } from '../dist/mcp-gateway/config.js';
import { openGatewayDb } from '../dist/mcp-gateway/db.js';
import { LeaseService } from '../dist/mcp-gateway/leases.js';
import { SessionService } from '../dist/mcp-gateway/sessions.js';
import { startGateway } from '../dist/mcp-gateway/main.js';
import { controlRequest } from '../dist/mcp-integration.js';
import {
  tempDir,
  startMockUpstream,
  makeGatewayFiles,
  connectMcp,
  resultText,
  wait,
} from './helpers.mjs';

const BLENDER_NODE = (id) => ({
  id,
  capabilities: ['blender'],
  capacity: 1,
  upstreams: { blender: { url: 'http://127.0.0.1:1/mcp' } },
});

async function directSetup(sessionCfg = { heartbeat_timeout_sec: 30, max_session_sec: 3600 }, tokenCfg = { ttl_sec: 2, max_lifetime_sec: 10, sliding: true }) {
  const dir = tempDir();
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const files = await makeGatewayFiles(dir, {
    nodes: [BLENDER_NODE('blender-01')],
    session: sessionCfg,
    token: tokenCfg,
  });
  const cfg = loadGatewayConfig(files.configPath);
  const db = openGatewayDb(cfg.state_dir);
  const leases = new LeaseService(db, () => cfg);
  const sessions = new SessionService(db, () => cfg, leases);
  const createSession = (jobId) =>
    sessions.createSession({
      job_id: jobId,
      profile: 'p1',
      mode: 'pr',
      workspace_dir: workspace,
      deadline_at: Math.floor(Date.now() / 1000) + 300,
    });
  return { dir, workspace, files, cfg, db, leases, sessions, createSession };
}

test('tokens are stored hashed, expire, slide with activity, and are revoked on close', async () => {
  const ctx = await directSetup();
  try {
    const a = ctx.createSession('job_a');
    const b = ctx.createSession('job_b');
    assert.notEqual(a.token, b.token);
    assert.equal(a.token.length >= 32, true);

    const tokenRows = ctx.db.prepare('SELECT token_hash, session_id FROM tokens').all();
    assert.equal(tokenRows.length, 2);
    for (const row of tokenRows) {
      assert.notEqual(row.token_hash, a.token);
      assert.notEqual(row.token_hash, b.token);
      assert.match(row.token_hash, /^[0-9a-f]{64}$/);
    }
    assert.equal(
      tokenRows.find((r) => r.session_id === a.session_id).token_hash,
      crypto.createHash('sha256').update(a.token).digest('hex')
    );

    // Cross-job isolation: each token maps only to its own session.
    const authA = ctx.sessions.authenticateToken(a.token);
    const authB = ctx.sessions.authenticateToken(b.token);
    assert.equal(authA.session.id, a.session_id);
    assert.equal(authA.session.job_id, 'job_a');
    assert.equal(authB.session.id, b.session_id);
    assert.equal(authB.session.job_id, 'job_b');

    // Token expiry with sliding extension on activity (ttl 2s).
    const c = ctx.createSession('job_c');
    const initialExp = ctx.db
      .prepare('SELECT expires_at FROM tokens WHERE session_id = ?')
      .get(c.session_id).expires_at;
    await wait(1200);
    assert.ok(ctx.sessions.authenticateToken(c.token), 'token valid before ttl');
    const slidExp = ctx.db
      .prepare('SELECT expires_at FROM tokens WHERE session_id = ?')
      .get(c.session_id).expires_at;
    assert.ok(slidExp > initialExp, 'sliding window extends token expiration');
    ctx.db
      .prepare('UPDATE tokens SET expires_at = ? WHERE session_id = ?')
      .run(Math.floor(Date.now() / 1000) - 1, c.session_id);
    assert.equal(ctx.sessions.authenticateToken(c.token), null, 'expired token is rejected');

    // Immediate revocation on session close.
    const d = ctx.createSession('job_d');
    assert.ok(ctx.sessions.authenticateToken(d.token));
    ctx.sessions.closeSession(d.session_id);
    assert.equal(ctx.sessions.authenticateToken(d.token), null);
    assert.throws(
      () => ctx.sessions.heartbeat(d.session_id),
      (e) => e.code === 'session_inactive'
    );
  } finally {
    ctx.db.close();
  }
});

test('worker liveness is required: missing heartbeat expires session and revokes tokens', async () => {
  const ctx = await directSetup({ heartbeat_timeout_sec: 1, max_session_sec: 3600 });
  try {
    const s = ctx.createSession('job_liveness');
    assert.ok(ctx.sessions.authenticateToken(s.token));
    await wait(1150);
    assert.equal(ctx.sessions.authenticateToken(s.token), null);
    ctx.sessions.sweepExpired();
    const row = ctx.db.prepare('SELECT status FROM sessions WHERE id = ?').get(s.session_id);
    assert.equal(row.status, 'expired');
    const tok = ctx.db.prepare('SELECT revoked_at FROM tokens WHERE session_id = ?').get(s.session_id);
    assert.ok(tok.revoked_at !== null);
  } finally {
    ctx.db.close();
  }
});

test('agent token cannot access control channel or issue tokens / renew leases via MCP', async () => {
  const dir = tempDir();
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const codewalker = await startMockUpstream({
    name: 'codewalker',
    tools: ['list_files', 'search', 'read_file', 'git_status', 'git_diff'],
    handler: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
  });
  const files = await makeGatewayFiles(dir, {
    nodes: [
      {
        id: 'cw-01',
        capabilities: ['codewalker'],
        upstreams: { codewalker: { url: codewalker.url } },
      },
    ],
  });
  const gw = await startGateway(files.configPath);
  try {
    const create = async (jobId) => {
      const res = await controlRequest({
        socketPath: files.socketPath,
        method: 'POST',
        urlPath: '/v1/sessions',
        token: files.controlToken,
        body: {
          job_id: jobId,
          profile: 'p1',
          mode: 'ask',
          workspace_dir: workspace,
          deadline_at: Math.floor(Date.now() / 1000) + 300,
        },
      });
      assert.equal(res.status, 201, res.body);
      return JSON.parse(res.body);
    };
    const a = await create('job_a');
    const b = await create('job_b');

    // Agent token is not a valid control token.
    const controlTry = await controlRequest({
      socketPath: files.socketPath,
      method: 'POST',
      urlPath: '/v1/sessions',
      token: a.token,
      body: { job_id: 'job_evil', profile: 'p1', mode: 'pr', workspace_dir: workspace },
    });
    assert.equal(controlTry.status, 401);
    const heartbeatTry = await controlRequest({
      socketPath: files.socketPath,
      method: 'POST',
      urlPath: `/v1/sessions/${encodeURIComponent(a.session_id)}/heartbeat`,
      token: a.token,
    });
    assert.equal(heartbeatTry.status, 401);

    const conn = await connectMcp(`http://127.0.0.1:${files.port}/mcp`, a.token);
    try {
      const listed = await conn.client.listTools();
      assert.ok(
        listed.tools.every((t) => t.name.startsWith('codewalker.')),
        'no token/session/lease management tools are exposed'
      );
      const before = {
        sessions: gw.services.db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c,
        tokens: gw.services.db.prepare('SELECT COUNT(*) AS c FROM tokens').get().c,
      };
      for (const name of ['session.create', 'tokens.issue', 'lease.renew', 'session.heartbeat', 'blender.render']) {
        const res = await conn.client.callTool({ name, arguments: { job_id: 'job_b' } });
        assert.equal(res.isError, true, `${name} must not be callable`);
        assert.match(resultText(res), /Ismeretlen eszköz|nem engedélyezett/);
      }
      const after = {
        sessions: gw.services.db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c,
        tokens: gw.services.db.prepare('SELECT COUNT(*) AS c FROM tokens').get().c,
      };
      assert.deepEqual(after, before);
    } finally {
      await conn.close();
    }

    // Closing session A revokes only A's token; B's token still works.
    const closeA = await controlRequest({
      socketPath: files.socketPath,
      method: 'POST',
      urlPath: `/v1/sessions/${encodeURIComponent(a.session_id)}/close`,
      token: files.controlToken,
    });
    assert.equal(closeA.status, 200);
    await assert.rejects(
      () => connectMcp(`http://127.0.0.1:${files.port}/mcp`, a.token),
      /401|Unauthorized|HTTP/i
    );
    const connB = await connectMcp(`http://127.0.0.1:${files.port}/mcp`, b.token);
    try {
      const listedB = await connB.client.listTools();
      assert.ok(listedB.tools.length > 0);
    } finally {
      await connB.close();
    }
  } finally {
    await gw.close();
    await codewalker.close();
  }
});
