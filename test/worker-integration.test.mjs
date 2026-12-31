import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startGateway } from '../dist/mcp-gateway/main.js';
import {
  prepareMcpSession,
  scrubAgentEnv,
} from '../dist/mcp-integration.js';
import { runAgent } from '../dist/runner.js';
import {
  tempDir,
  startMockUpstream,
  makeGatewayFiles,
  connectMcp,
} from './helpers.mjs';

const CLAUDE_RUNNER = { adapter: 'claude', model: 'test-model', timeout_sec: 30 };
const ORI_CODE_RUNNER = { adapter: 'ori', harness: 'ori-code', model: 'test-model', timeout_sec: 30 };

async function setupGateway() {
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
  const env = { ...process.env, FORGEBOT_MCP_CONTROL_TOKEN: files.controlToken };
  return { dir, workspace, files, gw, codewalker, env };
}

test('disabled MCP profile never contacts the gateway; unsupported required adapter fails before spawn', async () => {
  const ctx = await setupGateway();
  let calls = 0;
  const spy = async () => {
    calls++;
    return { status: 500, body: '{}' };
  };
  try {
    const disabled = await prepareMcpSession({
      profileName: 'p1',
      jobId: 'job_disabled',
      mode: 'ask',
      workspaceDir: ctx.workspace,
      runner: CLAUDE_RUNNER,
      mcp: { enabled: false, required: true, control_socket: ctx.files.socketPath },
      env: ctx.env,
      requestFn: spy,
    });
    assert.equal(disabled, null);
    assert.equal(calls, 0);

    await assert.rejects(
      () =>
        prepareMcpSession({
          profileName: 'p1',
          jobId: 'job_unsupported_req',
          mode: 'ask',
          workspaceDir: ctx.workspace,
          runner: ORI_CODE_RUNNER,
          mcp: { enabled: true, required: true, control_socket: ctx.files.socketPath },
          env: ctx.env,
          requestFn: spy,
        }),
      /nem támogatja/i
    );
    assert.equal(calls, 0, 'unsupported required adapter must fail before contacting gateway');

    const optionalUnsupported = await prepareMcpSession({
      profileName: 'p1',
      jobId: 'job_unsupported_opt',
      mode: 'ask',
      workspaceDir: ctx.workspace,
      runner: ORI_CODE_RUNNER,
      mcp: { enabled: true, required: false, control_socket: ctx.files.socketPath },
      env: ctx.env,
      requestFn: spy,
    });
    assert.equal(optionalUnsupported, null);
    assert.equal(calls, 0);
  } finally {
    await ctx.gw.close();
    await ctx.codewalker.close();
  }
});

test('optional MCP creates a 0600 config file, heartbeats, and closes/revokes cleanly', async () => {
  const ctx = await setupGateway();
  try {
    const session = await prepareMcpSession({
      profileName: 'p1',
      jobId: 'job_opt_up',
      mode: 'ask',
      workspaceDir: ctx.workspace,
      runner: CLAUDE_RUNNER,
      mcp: {
        enabled: true,
        required: false,
        control_socket: ctx.files.socketPath,
        heartbeat_interval_sec: 1,
      },
      env: ctx.env,
    });
    assert.ok(session);
    const dirStat = fs.statSync(session.tempDir);
    assert.equal(dirStat.mode & 0o777, 0o700);
    const fileStat = fs.statSync(session.mcpConfigPath);
    assert.equal(fileStat.mode & 0o777, 0o600);
    const raw = fs.readFileSync(session.mcpConfigPath, 'utf8');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.mcpServers.forgebot.type, 'http');
    assert.equal(parsed.mcpServers.forgebot.url, `http://127.0.0.1:${ctx.files.port}/mcp`);
    const bearer = parsed.mcpServers.forgebot.headers.Authorization;
    assert.match(bearer, /^Bearer /);
    assert.ok(!raw.includes(ctx.files.controlToken), 'control token must not be in agent config');
    assert.ok(!session.mcpConfigPath.includes(parsed.mcpServers.forgebot.headers.Authorization.slice(7)));

    const row = ctx.gw.services.db
      .prepare('SELECT status, job_id FROM sessions WHERE id = ?')
      .get(session.sessionId);
    assert.equal(row.status, 'active');
    assert.equal(row.job_id, 'job_opt_up');

    // The token in the config file works against the MCP endpoint.
    const conn = await connectMcp(parsed.mcpServers.forgebot.url, bearer.slice(7));
    try {
      const listed = await conn.client.listTools();
      assert.ok(listed.tools.some((t) => t.name === 'codewalker.read_file'));
    } finally {
      await conn.close();
    }

    await session.close();
    assert.equal(fs.existsSync(session.tempDir), false);
    const closed = ctx.gw.services.db
      .prepare('SELECT status FROM sessions WHERE id = ?')
      .get(session.sessionId);
    assert.equal(closed.status, 'closed');
    const tokenRevoked = ctx.gw.services.db
      .prepare('SELECT revoked_at FROM tokens WHERE session_id = ?')
      .get(session.sessionId);
    assert.ok(tokenRevoked.revoked_at !== null);
  } finally {
    await ctx.gw.close();
    await ctx.codewalker.close();
  }
});

test('gateway outage: MCP-free and optional jobs complete, required jobs fail before agent runs', async () => {
  const ctx = await setupGateway();
  const { files, workspace, env } = ctx;
  await ctx.gw.close();
  await ctx.codewalker.close();

  let agentRuns = 0;
  const fakeAgent = async (mcp) => {
    agentRuns++;
    return { ok: true, mcp: Boolean(mcp) };
  };
  const runJob = async (jobId, mcp, runner = CLAUDE_RUNNER) => {
    const session = await prepareMcpSession({
      profileName: 'p1',
      jobId,
      mode: 'ask',
      workspaceDir: workspace,
      runner,
      mcp: { ...mcp, control_socket: files.socketPath },
      env,
    });
    try {
      return await fakeAgent(session);
    } finally {
      await session?.close();
    }
  };

  // MCP disabled job succeeds without gateway.
  const disabledResult = await runJob('job_no_mcp', { enabled: false });
  assert.equal(disabledResult.ok, true);
  assert.equal(disabledResult.mcp, false);

  // Optional MCP job falls back and completes without gateway.
  const optionalResult = await runJob('job_opt_down', { enabled: true, required: false });
  assert.equal(optionalResult.ok, true);
  assert.equal(optionalResult.mcp, false);

  // Required MCP job fails clearly before any agent run.
  const runsBefore = agentRuns;
  await assert.rejects(
    () => runJob('job_req_down', { enabled: true, required: true }),
    /MCP gateway nem elérhető.*kötelező MCP-s job nem indul el/i
  );
  assert.equal(agentRuns, runsBefore, 'agent must not run for required MCP job when gateway is down');

  // Missing control token behaves the same way.
  const envNoToken = { ...env };
  delete envNoToken.FORGEBOT_MCP_CONTROL_TOKEN;
  await assert.rejects(
    () =>
      prepareMcpSession({
        profileName: 'p1',
        jobId: 'job_req_no_token',
        mode: 'ask',
        workspaceDir: workspace,
        runner: CLAUDE_RUNNER,
        mcp: { enabled: true, required: true, control_socket: files.socketPath },
        env: envNoToken,
      }),
    /Hiányzó MCP vezérlő token/
  );
  const optionalNoToken = await prepareMcpSession({
    profileName: 'p1',
    jobId: 'job_opt_no_token',
    mode: 'ask',
    workspaceDir: workspace,
    runner: CLAUDE_RUNNER,
    mcp: { enabled: true, required: false, control_socket: files.socketPath },
    env: envNoToken,
  });
  assert.equal(optionalNoToken, null);
});

test('scrubAgentEnv removes control and MCP secrets from the agent environment', () => {
  const env = {
    PATH: '/bin',
    FORGEBOT_MCP_CONTROL_TOKEN: 'secret-a',
    FORGEBOT_MCP_GATEWAY_URL: 'http://127.0.0.1:8090/mcp',
    CUSTOM_MCP_TOKEN: 'secret-b',
    OPENROUTER_API_KEY: 'ok-key',
  };
  const scrubbed = scrubAgentEnv(env, ['CUSTOM_MCP_TOKEN']);
  assert.equal(scrubbed.PATH, '/bin');
  assert.equal(scrubbed.OPENROUTER_API_KEY, 'ok-key');
  assert.equal(scrubbed.FORGEBOT_MCP_CONTROL_TOKEN, undefined);
  assert.equal(scrubbed.FORGEBOT_MCP_GATEWAY_URL, undefined);
  assert.equal(scrubbed.CUSTOM_MCP_TOKEN, undefined);
  assert.ok(!JSON.stringify(scrubbed).includes('secret-a'));
  assert.ok(!JSON.stringify(scrubbed).includes('secret-b'));
});

test('runner injects --mcp-config only via file, scrubs env, and deletes config on success and failure', async () => {
  const dir = tempDir();
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  const argvOut = path.join(dir, 'argv.txt');
  const envOut = path.join(dir, 'env.txt');
  const claudePath = path.join(binDir, 'claude');
  fs.writeFileSync(
    claudePath,
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvOut}'\nenv > '${envOut}'\necho ok\n`,
    { mode: 0o755 }
  );
  fs.chmodSync(claudePath, 0o755);

  const mcpConfigPath = path.join(dir, 'mcp.json');
  fs.writeFileSync(mcpConfigPath, '{"mcpServers":{}}', { mode: 0o600 });
  const logPath = path.join(dir, 'run.log');
  const homeDir = path.join(dir, 'home');
  fs.mkdirSync(homeDir);
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath ?? ''}`;
  process.env.FORGEBOT_MCP_CONTROL_TOKEN = 'secret-control-token';
  process.env.FORGEBOT_MCP_EXTRA = 'secret-extra';
  process.env.CUSTOM_MCP_TOKEN = 'secret-custom';
  try {
    const result = await runAgent({
      mode: 'ask',
      runner: CLAUDE_RUNNER,
      prompt: 'hello',
      cwd: workspace,
      homeDir,
      openRouterApiKey: 'test-key',
      logPath,
      mcpConfigPath,
      scrubEnvKeys: ['CUSTOM_MCP_TOKEN'],
      onStatus: () => {},
    });
    assert.equal(result.exitCode, 0);
    const argv = fs.readFileSync(argvOut, 'utf8').trim().split('\n');
    const idx = argv.indexOf('--mcp-config');
    assert.ok(idx !== -1, `argv: ${argv.join(' ')}`);
    assert.equal(argv[idx + 1], mcpConfigPath);
    assert.ok(argv.includes('--strict-mcp-config'));
    const childEnv = fs.readFileSync(envOut, 'utf8');
    assert.ok(!childEnv.includes('secret-control-token'));
    assert.ok(!childEnv.includes('secret-extra'));
    assert.ok(!childEnv.includes('secret-custom'));
    assert.ok(!/FORGEBOT_MCP_/.test(childEnv));
    assert.equal(fs.existsSync(mcpConfigPath), false, 'config file deleted after run');

    // Failure path (spawn error) still deletes the config file.
    const failConfigPath = path.join(dir, 'mcp-fail.json');
    fs.writeFileSync(failConfigPath, '{"mcpServers":{}}', { mode: 0o600 });
    process.env.PATH = path.join(dir, 'empty-bin');
    fs.mkdirSync(path.join(dir, 'empty-bin'));
    const failed = await runAgent({
      mode: 'ask',
      runner: CLAUDE_RUNNER,
      prompt: 'hello',
      cwd: workspace,
      homeDir,
      openRouterApiKey: 'test-key',
      logPath,
      mcpConfigPath: failConfigPath,
      onStatus: () => {},
    });
    assert.notEqual(failed.exitCode, 0);
    assert.equal(fs.existsSync(failConfigPath), false, 'config file deleted on failure');
  } finally {
    process.env.PATH = oldPath;
    delete process.env.FORGEBOT_MCP_CONTROL_TOKEN;
    delete process.env.FORGEBOT_MCP_EXTRA;
    delete process.env.CUSTOM_MCP_TOKEN;
  }
});
