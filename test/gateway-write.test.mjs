import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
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

async function setupBlender(handler) {
  const dir = tempDir();
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const blender = await startMockUpstream({
    name: 'blender',
    tools: ['get_state', 'render', 'execute_script'],
    handler,
  });
  const files = await makeGatewayFiles(dir, {
    request_timeout_sec: 5,
    nodes: [
      {
        id: 'blender-01',
        capabilities: ['blender'],
        capacity: 1,
        upstreams: { blender: { url: blender.url, timeout_sec: 1 } },
      },
    ],
  });
  const gw = await startGateway(files.configPath);
  const create = async (jobId, mode = 'pr') => {
    const res = await controlRequest({
      socketPath: files.socketPath,
      method: 'POST',
      urlPath: '/v1/sessions',
      token: files.controlToken,
      body: {
        job_id: jobId,
        profile: 'p1',
        mode,
        workspace_dir: workspace,
        deadline_at: Math.floor(Date.now() / 1000) + 300,
      },
    });
    assert.equal(res.status, 201, res.body);
    return JSON.parse(res.body);
  };
  return { dir, workspace, files, gw, blender, create };
}

test('timed out Blender write calls upstream exactly once; repeat and new key are blocked, node quarantined', async () => {
  let calls = 0;
  const ctx = await setupBlender(async (params) => {
    if (params.name === 'render') {
      calls++;
      return await new Promise(() => {});
    }
    return { content: [{ type: 'text', text: 'state' }] };
  });
  try {
    const s = await ctx.create('job_timeout');
    const conn = await connectMcp(`http://127.0.0.1:${ctx.files.port}/mcp`, s.token);
    try {
      const started = Date.now();
      const first = await conn.client.callTool({
        name: 'blender.render',
        arguments: { script: 'UNIQUE_SECRET_BODY', idempotency_key: 'k1' },
      });
      const elapsed = Date.now() - started;
      assert.equal(first.isError, true, resultText(first));
      assert.match(resultText(first), /bizonytalan/i);
      assert.equal(calls, 1, 'exactly one upstream write call on timeout');
      assert.ok(elapsed >= 800, `expected timeout around 1s, got ${elapsed}ms`);

      const repeatSame = await conn.client.callTool({
        name: 'blender.render',
        arguments: { script: 'UNIQUE_SECRET_BODY', idempotency_key: 'k1' },
      });
      assert.equal(repeatSame.isError, true);
      assert.equal(calls, 1, 'same idempotency key must not resend');

      const newKey = await conn.client.callTool({
        name: 'blender.render',
        arguments: { script: 'UNIQUE_SECRET_BODY', idempotency_key: 'k2' },
      });
      assert.equal(newKey.isError, true);
      assert.equal(calls, 1, 'new key on quarantined node must not send');

      const op = ctx.gw.services.db
        .prepare('SELECT state FROM ops WHERE idempotency_key = ?')
        .get('k1');
      assert.equal(op.state, 'unknown');
      const nodeState = ctx.gw.services.db
        .prepare("SELECT quarantined, write_blocked FROM node_state WHERE node_id = 'blender-01'")
        .get();
      assert.equal(nodeState.quarantined, 1);
      assert.equal(nodeState.write_blocked, 1);

      // Even reads on the quarantined node are refused.
      const read = await conn.client.callTool({ name: 'blender.get_state', arguments: {} });
      assert.equal(read.isError, true);

      const auditRaw = fs.readFileSync(ctx.files.auditLog, 'utf8');
      assert.ok(!auditRaw.includes('UNIQUE_SECRET_BODY'));
    } finally {
      await conn.close();
    }
  } finally {
    await ctx.gw.close();
    await ctx.blender.close();
  }
});

test('successful write result is replayed for the same key and audit failure rejects writes before upstream', async () => {
  let calls = 0;
  const ctx = await setupBlender(async (params) => {
    calls++;
    return { content: [{ type: 'text', text: `done:${params.name}` }] };
  });
  try {
    const s = await ctx.create('job_replay');
    const conn = await connectMcp(`http://127.0.0.1:${ctx.files.port}/mcp`, s.token);
    try {
      const first = await conn.client.callTool({
        name: 'blender.render',
        arguments: { scene: 's', idempotency_key: 'ok-1' },
      });
      assert.notEqual(first.isError, true, resultText(first));
      assert.equal(calls, 1);
      const replay = await conn.client.callTool({
        name: 'blender.render',
        arguments: { scene: 's', idempotency_key: 'ok-1' },
      });
      assert.notEqual(replay.isError, true);
      assert.equal(resultText(replay), resultText(first));
      assert.equal(calls, 1);

      // Break the audit log (replace with a directory) and verify write rejection.
      fs.rmSync(ctx.files.auditLog, { force: true });
      fs.mkdirSync(ctx.files.auditLog);
      const rejected = await conn.client.callTool({
        name: 'blender.render',
        arguments: { scene: 's', idempotency_key: 'audit-fail' },
      });
      assert.equal(rejected.isError, true);
      assert.match(resultText(rejected), /audit/i);
      assert.equal(calls, 1, 'write must be rejected before upstream on audit failure');
      const op = ctx.gw.services.db
        .prepare('SELECT COUNT(*) AS c FROM ops WHERE idempotency_key = ?')
        .get('audit-fail');
      assert.equal(op.c, 0);
    } finally {
      await conn.close();
    }
  } finally {
    await ctx.gw.close();
    await ctx.blender.close();
  }
});
