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
  writeGatewayConfig,
  connectMcp,
  resultText,
} from './helpers.mjs';

const CODEWALKER_TOOLS = ['list_files', 'search', 'read_file', 'git_status', 'git_diff'];
const BLENDER_TOOLS = ['get_state', 'render', 'execute_script'];

async function setup() {
  const dir = tempDir();
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  let blenderCalls = 0;
  let codewalkerCalls = 0;
  const codewalker = await startMockUpstream({
    name: 'codewalker',
    tools: [...CODEWALKER_TOOLS, 'delete_all'],
    handler: async (params) => {
      codewalkerCalls++;
      return { content: [{ type: 'text', text: JSON.stringify({ tool: params.name, args: params.arguments }) }] };
    },
  });
  const blender = await startMockUpstream({
    name: 'blender',
    tools: BLENDER_TOOLS,
    handler: async (params) => {
      blenderCalls++;
      return { content: [{ type: 'text', text: JSON.stringify({ blender: params.name }) }] };
    },
  });
  const files = await makeGatewayFiles(dir, {
    nodes: [
      {
        id: 'codewalker-01',
        capabilities: ['codewalker'],
        upstreams: { codewalker: { url: codewalker.url } },
      },
      {
        id: 'blender-01',
        capabilities: ['blender'],
        capacity: 1,
        upstreams: { blender: { url: blender.url } },
      },
    ],
  });
  const gw = await startGateway(files.configPath);
  const createSession = async (jobId, mode, profile = 'prof1') => {
    const res = await controlRequest({
      socketPath: files.socketPath,
      method: 'POST',
      urlPath: '/v1/sessions',
      token: files.controlToken,
      body: {
        job_id: jobId,
        profile,
        mode,
        workspace_dir: workspace,
        deadline_at: Math.floor(Date.now() / 1000) + 300,
      },
    });
    assert.equal(res.status, 201, res.body);
    return JSON.parse(res.body);
  };
  return {
    dir,
    workspace,
    files,
    gw,
    codewalker,
    blender,
    createSession,
    getBlenderCalls: () => blenderCalls,
    getCodewalkerCalls: () => codewalkerCalls,
  };
}

test('ask/plan only see and call read-only CodeWalker tools; forbidden and unknown tools denied', async () => {
  const ctx = await setup();
  try {
    const ask = await ctx.createSession('job_ask_1', 'ask');
    const conn = await connectMcp(`http://127.0.0.1:${ctx.files.port}/mcp`, ask.token);
    try {
      const listed = await conn.client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'codewalker.git_diff',
        'codewalker.git_status',
        'codewalker.list_files',
        'codewalker.read_file',
        'codewalker.search',
      ]);
      // Upstream-advertised extra tool must not leak into the catalog.
      assert.ok(!names.includes('delete_all'));
      assert.ok(!names.some((n) => n.startsWith('blender.')));

      const readRes = await conn.client.callTool({
        name: 'codewalker.read_file',
        arguments: { path: 'README.md' },
      });
      assert.notEqual(readRes.isError, true);
      assert.match(resultText(readRes), /read_file/);
      assert.equal(ctx.getCodewalkerCalls(), 1);

      const blenderRes = await conn.client.callTool({
        name: 'blender.render',
        arguments: { idempotency_key: 'k1' },
      });
      assert.equal(blenderRes.isError, true);
      assert.match(resultText(blenderRes), /nem engedélyezett/);
      assert.equal(ctx.getBlenderCalls(), 0);

      const unknownRes = await conn.client.callTool({
        name: 'codewalker.delete_everything',
        arguments: {},
      });
      assert.equal(unknownRes.isError, true);
      assert.match(resultText(unknownRes), /Ismeretlen eszköz/);
      assert.equal(ctx.getCodewalkerCalls(), 1);
    } finally {
      await conn.close();
    }

    const plan = await ctx.createSession('job_plan_1', 'plan');
    const planConn = await connectMcp(`http://127.0.0.1:${ctx.files.port}/mcp`, plan.token);
    try {
      const listed = await planConn.client.listTools();
      assert.ok(listed.tools.every((t) => t.name.startsWith('codewalker.')));
      const blenderRes = await planConn.client.callTool({
        name: 'blender.get_state',
        arguments: {},
      });
      assert.equal(blenderRes.isError, true);
      assert.equal(ctx.getBlenderCalls(), 0);
    } finally {
      await planConn.close();
    }
  } finally {
    await ctx.gw.close();
    await ctx.codewalker.close();
    await ctx.blender.close();
  }
});

test('pr mode can call Blender, writes require idempotency key, and permissions reload applies on next call', async () => {
  const ctx = await setup();
  try {
    const pr = await ctx.createSession('job_pr_1', 'pr');
    const conn = await connectMcp(`http://127.0.0.1:${ctx.files.port}/mcp`, pr.token);
    try {
      const listed = await conn.client.listTools();
      const names = listed.tools.map((t) => t.name);
      assert.ok(names.includes('blender.render'));
      assert.ok(names.includes('codewalker.read_file'));

      const missingKey = await conn.client.callTool({
        name: 'blender.render',
        arguments: { scene: 'a' },
      });
      assert.equal(missingKey.isError, true);
      assert.match(resultText(missingKey), /idempotency_key/);
      assert.equal(ctx.getBlenderCalls(), 0);

      const renderRes = await conn.client.callTool({
        name: 'blender.render',
        arguments: { scene: 'a', idempotency_key: 'render-1' },
      });
      assert.notEqual(renderRes.isError, true);
      assert.match(resultText(renderRes), /render/);
      assert.equal(ctx.getBlenderCalls(), 1);

      const replay = await conn.client.callTool({
        name: 'blender.render',
        arguments: { scene: 'a', idempotency_key: 'render-1' },
      });
      assert.notEqual(replay.isError, true);
      assert.equal(ctx.getBlenderCalls(), 1);
      assert.equal(resultText(replay), resultText(renderRes));

      // Revoke codewalker.read_file via config reload: next call must be denied for the same token.
      const cfg = JSON.parse(fs.readFileSync(ctx.files.configPath, 'utf8'));
      cfg.permissions = {
        default: {
          ask: ['codewalker.list_files'],
          plan: ['codewalker.list_files'],
          pr: ['codewalker.list_files', 'blender.get_state', 'blender.render'],
        },
      };
      await writeGatewayConfig(ctx.dir, cfg);
      const reloaded = ctx.gw.reload();
      assert.equal(reloaded.ok, true, JSON.stringify(reloaded));

      const denied = await conn.client.callTool({
        name: 'codewalker.read_file',
        arguments: { path: 'x' },
      });
      assert.equal(denied.isError, true);
      assert.match(resultText(denied), /nem engedélyezett/);

      const listedAfter = await conn.client.listTools();
      assert.ok(!listedAfter.tools.some((t) => t.name === 'codewalker.read_file'));
    } finally {
      await conn.close();
    }
  } finally {
    await ctx.gw.close();
    await ctx.codewalker.close();
    await ctx.blender.close();
  }
});

test('invalid token is rejected and secrets never appear in audit log', async () => {
  const ctx = await setup();
  try {
    await assert.rejects(
      () => connectMcp(`http://127.0.0.1:${ctx.files.port}/mcp`, 'invalid-token'),
      /401|Unauthorized|HTTP/i
    );
    const pr = await ctx.createSession('job_pr_audit', 'pr');
    const conn = await connectMcp(`http://127.0.0.1:${ctx.files.port}/mcp`, pr.token);
    try {
      await conn.client.callTool({
        name: 'blender.execute_script',
        arguments: { script: 'RAW_SECRET_SCRIPT_BODY', idempotency_key: 'audit-1' },
      });
    } finally {
      await conn.close();
    }
    const auditRaw = fs.readFileSync(ctx.files.auditLog, 'utf8');
    assert.ok(!auditRaw.includes(pr.token), 'agent token must not be in audit');
    assert.ok(!auditRaw.includes(ctx.files.controlToken), 'control token must not be in audit');
    assert.ok(!auditRaw.includes('RAW_SECRET_SCRIPT_BODY'), 'raw params must not be in audit');
    assert.ok(!/authorization/i.test(auditRaw), 'Authorization must not be in audit');
    assert.ok(auditRaw.includes('blender.execute_script'));
    assert.ok(auditRaw.includes('job_pr_audit'));
    const entries = auditRaw.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(entries.some((e) => e.event === 'write_intent'));
    assert.ok(entries.some((e) => e.event === 'tool_call' && e.decision === 'allow'));
  } finally {
    await ctx.gw.close();
    await ctx.codewalker.close();
    await ctx.blender.close();
  }
});
