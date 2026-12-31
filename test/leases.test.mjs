import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { loadGatewayConfig } from '../dist/mcp-gateway/config.js';
import { openGatewayDb } from '../dist/mcp-gateway/db.js';
import { LeaseService } from '../dist/mcp-gateway/leases.js';
import { SessionService } from '../dist/mcp-gateway/sessions.js';
import { IdempotencyStore } from '../dist/mcp-gateway/idempotency.js';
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

async function directSetup(nodes, sessionCfg = { heartbeat_timeout_sec: 30, max_session_sec: 3600 }) {
  const dir = tempDir();
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const files = await makeGatewayFiles(dir, { nodes, session: sessionCfg });
  let cfg = loadGatewayConfig(files.configPath);
  const db = openGatewayDb(cfg.state_dir);
  const leases = new LeaseService(db, () => cfg);
  const sessions = new SessionService(db, () => cfg, leases);
  const idem = new IdempotencyStore(db);
  const createSession = (jobId) =>
    sessions.createSession({
      job_id: jobId,
      profile: 'p1',
      mode: 'pr',
      workspace_dir: workspace,
      deadline_at: Math.floor(Date.now() / 1000) + 300,
    });
  return {
    dir,
    workspace,
    files,
    db,
    leases,
    sessions,
    idem,
    createSession,
    setConfig(next) {
      cfg = next;
    },
    getConfig: () => cfg,
  };
}

const BLENDER_NODE = (id) => ({
  id,
  capabilities: ['blender'],
  capacity: 1,
  upstreams: { blender: { url: 'http://127.0.0.1:1/mcp' } },
});

test('node lease is pinned for the session, fencing increments, and no silent reroute after config change', async () => {
  const ctx = await directSetup([BLENDER_NODE('blender-01')]);
  try {
    const s1 = ctx.createSession('job_1');
    const lease1 = ctx.leases.acquireForSession(s1.session_id, 'job_1', 'blender');
    assert.equal(lease1.node_id, 'blender-01');
    assert.equal(lease1.fencing, 1);

    // Add a second node (like a config reload would); the pinned session must stay on node 1.
    ctx.setConfig({
      ...ctx.getConfig(),
      nodes: [BLENDER_NODE('blender-01'), BLENDER_NODE('blender-02')],
    });
    const lease1Again = ctx.leases.acquireForSession(s1.session_id, 'job_1', 'blender');
    assert.equal(lease1Again.id, lease1.id);
    assert.equal(lease1Again.node_id, 'blender-01');
    assert.equal(lease1Again.fencing, 1);

    const s2 = ctx.createSession('job_2');
    const lease2 = ctx.leases.acquireForSession(s2.session_id, 'job_2', 'blender');
    assert.equal(lease2.node_id, 'blender-02');
    assert.equal(lease2.fencing, 1);

    const s3 = ctx.createSession('job_3');
    assert.throws(
      () => ctx.leases.acquireForSession(s3.session_id, 'job_3', 'blender'),
      (err) => err.code === 'no_capacity'
    );

    // Reload removes the pinned node entirely; the session must error, not move to node 2.
    ctx.setConfig({ ...ctx.getConfig(), nodes: [BLENDER_NODE('blender-02')] });
    assert.throws(
      () => ctx.leases.acquireForSession(s1.session_id, 'job_1', 'blender'),
      (err) => err.code === 'pinned_node_unavailable'
    );
  } finally {
    ctx.db.close();
  }
});

test('lease expiry releases a clean node, but quarantines after an unresolved write until cleared', async () => {
  const ctx = await directSetup([BLENDER_NODE('blender-01')], {
    heartbeat_timeout_sec: 1,
    max_session_sec: 3600,
  });
  try {
    // Clean expiry
    const s1 = ctx.createSession('job_clean');
    const l1 = ctx.leases.acquireForSession(s1.session_id, 'job_clean', 'blender');
    assert.equal(l1.node_id, 'blender-01');
    ctx.leases.sweepExpired(Math.floor(Date.now() / 1000) + 5);
    const row = ctx.db.prepare('SELECT state FROM leases WHERE id = ?').get(l1.id);
    assert.equal(row.state, 'expired');
    assert.equal(ctx.leases.getNodeState('blender-01').quarantined, 0);

    const s2 = ctx.createSession('job_next');
    const l2 = ctx.leases.acquireForSession(s2.session_id, 'job_next', 'blender');
    assert.equal(l2.node_id, 'blender-01');
    assert.equal(l2.fencing, 2);

    // Unresolved write -> expiry quarantines the node
    const created = ctx.idem.createOp({
      session_id: s2.session_id,
      job_id: 'job_next',
      tool: 'blender.render',
      idempotency_key: 'k-unknown',
      node_id: 'blender-01',
      fencing: l2.fencing,
    });
    ctx.idem.markRunning(created.op.id, 'blender-01', l2.fencing);
    ctx.idem.markUnknown(created.op.id, 'timeout');
    ctx.leases.sweepExpired(Math.floor(Date.now() / 1000) + 10);
    const row2 = ctx.db.prepare('SELECT state FROM leases WHERE id = ?').get(l2.id);
    assert.equal(row2.state, 'quarantined');
    assert.equal(ctx.leases.getNodeState('blender-01').quarantined, 1);

    const s3 = ctx.createSession('job_blocked');
    assert.throws(
      () => ctx.leases.acquireForSession(s3.session_id, 'job_blocked', 'blender'),
      (err) => err.code === 'no_capacity' || err.code === 'node_quarantined'
    );

    // Operator clears quarantine after checking the node.
    ctx.leases.clearQuarantine('blender-01');
    assert.equal(ctx.leases.getNodeState('blender-01').quarantined, 0);
    const s4 = ctx.createSession('job_after_check');
    const l4 = ctx.leases.acquireForSession(s4.session_id, 'job_after_check', 'blender');
    assert.equal(l4.node_id, 'blender-01');
    assert.ok(l4.fencing > l2.fencing);
    // A korábbi, operátor által ellenőrzött unknown op nem karanténoz újra.
    ctx.leases.sweepExpired(Math.floor(Date.now() / 1000) + 20);
    const row4 = ctx.db.prepare('SELECT state FROM leases WHERE id = ?').get(l4.id);
    assert.equal(row4.state, 'expired');
    assert.equal(ctx.leases.getNodeState('blender-01').quarantined, 0);
  } finally {
    ctx.db.close();
  }
});

test('parallel Blender requests get at most one lease per node; closing the lease allows the next job with new fencing', async () => {
  const dir = tempDir();
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  let calls = 0;
  const blender = await startMockUpstream({
    name: 'blender',
    tools: ['get_state', 'render', 'execute_script'],
    handler: async (params) => {
      calls++;
      await wait(150);
      return { content: [{ type: 'text', text: `${params.name}:ok` }] };
    },
  });
  const files = await makeGatewayFiles(dir, {
    nodes: [
      {
        id: 'blender-01',
        capabilities: ['blender'],
        capacity: 1,
        upstreams: { blender: { url: blender.url } },
      },
    ],
  });
  const gw = await startGateway(files.configPath);
  const create = async (jobId) => {
    const res = await controlRequest({
      socketPath: files.socketPath,
      method: 'POST',
      urlPath: '/v1/sessions',
      token: files.controlToken,
      body: {
        job_id: jobId,
        profile: 'p1',
        mode: 'pr',
        workspace_dir: workspace,
        deadline_at: Math.floor(Date.now() / 1000) + 300,
      },
    });
    assert.equal(res.status, 201, res.body);
    return JSON.parse(res.body);
  };
  try {
    const a = await create('job_a');
    const b = await create('job_b');
    const connA = await connectMcp(`http://127.0.0.1:${files.port}/mcp`, a.token);
    const connB = await connectMcp(`http://127.0.0.1:${files.port}/mcp`, b.token);
    try {
      const [ra, rb] = await Promise.all([
        connA.client.callTool({ name: 'blender.get_state', arguments: {} }),
        connB.client.callTool({ name: 'blender.get_state', arguments: {} }),
      ]);
      const results = [ra, rb];
      const ok = results.filter((r) => r.isError !== true);
      const failed = results.filter((r) => r.isError === true);
      assert.equal(ok.length, 1, JSON.stringify(results));
      assert.equal(failed.length, 1);
      assert.match(resultText(failed[0]), /kapacitás|karantén|lease/i);
      assert.equal(calls, 1);

      const active = gw.services.db
        .prepare("SELECT COUNT(*) AS c FROM leases WHERE node_id = 'blender-01' AND state = 'active'")
        .get();
      assert.equal(active.c, 1);
      const leaseRow = gw.services.db
        .prepare("SELECT * FROM leases WHERE node_id = 'blender-01' AND state = 'active'")
        .get();
      assert.equal(leaseRow.fencing, 1);

      const winnerConn = ra.isError !== true ? connA : connB;
      const winner = ra.isError !== true ? a : b;
      const winnerRes = await winnerConn.client.callTool({ name: 'blender.get_state', arguments: {} });
      assert.notEqual(winnerRes.isError, true);
      const leaseRow2 = gw.services.db
        .prepare("SELECT * FROM leases WHERE session_id = ? AND state = 'active'")
        .get(winner.session_id);
      assert.equal(leaseRow2.id, leaseRow.id);
      assert.equal(leaseRow2.node_id, 'blender-01');

      // Close winner session -> lease released -> other session can now acquire with higher fencing.
      const closeRes = await controlRequest({
        socketPath: files.socketPath,
        method: 'POST',
        urlPath: `/v1/sessions/${winner.session_id}/close`,
        token: files.controlToken,
      });
      assert.equal(closeRes.status, 200);
      const loserConn = ra.isError === true ? connA : connB;
      const afterClose = await loserConn.client.callTool({ name: 'blender.get_state', arguments: {} });
      assert.notEqual(afterClose.isError, true, resultText(afterClose));
      const newer = gw.services.db
        .prepare("SELECT * FROM leases WHERE node_id = 'blender-01' AND state = 'active'")
        .get();
      assert.ok(newer.fencing >= 2);
    } finally {
      await connA.close();
      await connB.close();
    }
  } finally {
    await gw.close();
    await blender.close();
  }
});
