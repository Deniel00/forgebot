import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startGateway } from '../dist/mcp-gateway/main.js';
import { controlRequest } from '../dist/mcp-integration.js';
import {
  tempDir,
  writeEnvFile,
  makeGatewayFiles,
  connectMcp,
  resultText,
} from './helpers.mjs';
import { createSimpleFakeSftp } from './fake-sftp.mjs';

test('gateway artifacts tools: policy, SFTP env secrets, idempotency and hash reconciliation', async () => {
  const dir = tempDir();
  const workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const sftpEnv = writeEnvFile(path.join(dir, 'sftp.env'), {
    SFTP_PASSWORD: 'super-secret-sftp-password',
  });
  const files = await makeGatewayFiles(dir, {
    nodes: [
      {
        id: 'art-01',
        capabilities: ['artifacts'],
        artifact: {
          host: 'fake-sftp',
          username: 'artifact-user',
          env_file: sftpEnv,
          password_env: 'SFTP_PASSWORD',
          remote_root: '/srv/artifacts',
          max_file_bytes: 1024,
          quota_bytes: 4096,
        },
      },
    ],
    permissions: {
      default: {
        ask: ['codewalker.list_files'],
        plan: ['codewalker.list_files'],
        pr: ['artifacts.push', 'artifacts.pull'],
      },
    },
  });
  const fake = createSimpleFakeSftp();
  const gw = await startGateway(files.configPath, { sftpFactory: () => fake.api });
  const create = async (jobId, mode) => {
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
  try {
    fs.writeFileSync(path.join(workspace, 'data.bin'), 'artifact-content-1');
    const pr = await create('job_art_gw', 'pr');
    const conn = await connectMcp(`http://127.0.0.1:${files.port}/mcp`, pr.token);
    try {
      const listed = await conn.client.listTools();
      assert.deepEqual(listed.tools.map((t) => t.name).sort(), ['artifacts.pull', 'artifacts.push']);

      const pushed = await conn.client.callTool({
        name: 'artifacts.push',
        arguments: { path: 'data.bin', artifact_path: 'out/data.bin', idempotency_key: 'push-1' },
      });
      assert.notEqual(pushed.isError, true, resultText(pushed));
      const payload = JSON.parse(resultText(pushed));
      assert.equal(payload.size, Buffer.byteLength('artifact-content-1'));
      assert.equal(payload.sha256, crypto.createHash('sha256').update('artifact-content-1').digest('hex'));
      assert.equal(fake.read('/srv/artifacts/job_art_gw/out/data.bin'), 'artifact-content-1');
      assert.equal(fake.getWrites(), 1);
      assert.equal(fake.getConnectOptions()[0].password, 'super-secret-sftp-password');

      // Same key replays without writing again.
      const replay = await conn.client.callTool({
        name: 'artifacts.push',
        arguments: { path: 'data.bin', artifact_path: 'out/data.bin', idempotency_key: 'push-1' },
      });
      assert.notEqual(replay.isError, true);
      assert.equal(resultText(replay), resultText(pushed));
      assert.equal(fake.getWrites(), 1);

      // Simulate an unknown outcome from a prior attempt: reconciliation by content hash succeeds
      // without re-uploading, because the remote file matches the computed hash/size.
      gw.services.db
        .prepare("UPDATE ops SET state = 'unknown', error_kind = 'timeout' WHERE idempotency_key = 'push-1'")
        .run();
      const reconciled = await conn.client.callTool({
        name: 'artifacts.push',
        arguments: { path: 'data.bin', artifact_path: 'out/data.bin', idempotency_key: 'push-1' },
      });
      assert.notEqual(reconciled.isError, true, resultText(reconciled));
      assert.equal(fake.getWrites(), 1, 'reconciled upload must not rewrite');
      const opState = gw.services.db
        .prepare("SELECT state FROM ops WHERE idempotency_key = 'push-1'")
        .get();
      assert.equal(opState.state, 'succeeded');

      // Unknown outcome with different local content for the same key is a conflict.
      gw.services.db
        .prepare("UPDATE ops SET state = 'unknown' WHERE idempotency_key = 'push-1'")
        .run();
      fs.writeFileSync(path.join(workspace, 'data.bin'), 'artifact-content-DIFFERENT');
      const conflict = await conn.client.callTool({
        name: 'artifacts.push',
        arguments: { path: 'data.bin', artifact_path: 'out/data.bin', idempotency_key: 'push-1' },
      });
      assert.equal(conflict.isError, true);
      assert.match(resultText(conflict), /eltérő tartalom|egyeztetés/i);
      assert.equal(fake.getWrites(), 1);

      // Path traversal is rejected through the MCP tool as well.
      const traversal = await conn.client.callTool({
        name: 'artifacts.push',
        arguments: { path: '../escape', idempotency_key: 'push-2' },
      });
      assert.equal(traversal.isError, true);
      assert.match(resultText(traversal), /relatív|útvonal/i);

      // Pull back to a new workspace-relative path.
      fs.writeFileSync(path.join(workspace, 'data.bin'), 'artifact-content-1');
      const pulled = await conn.client.callTool({
        name: 'artifacts.pull',
        arguments: {
          artifact_path: 'out/data.bin',
          path: 'restored/data.bin',
          expected_sha256: payload.sha256,
          expected_size: payload.size,
        },
      });
      assert.notEqual(pulled.isError, true, resultText(pulled));
      assert.equal(
        fs.readFileSync(path.join(workspace, 'restored/data.bin'), 'utf8'),
        'artifact-content-1'
      );

      assert.ok(!fs.readFileSync(files.auditLog, 'utf8').includes('super-secret-sftp-password'));
    } finally {
      await conn.close();
    }

    const ask = await create('job_art_ask', 'ask');
    const askConn = await connectMcp(`http://127.0.0.1:${files.port}/mcp`, ask.token);
    try {
      const listed = await askConn.client.listTools();
      assert.ok(!listed.tools.some((t) => t.name.startsWith('artifacts.')));
      const denied = await askConn.client.callTool({
        name: 'artifacts.push',
        arguments: { path: 'data.bin', idempotency_key: 'ask-push' },
      });
      assert.equal(denied.isError, true);
      assert.match(resultText(denied), /nem engedélyezett/);
    } finally {
      await askConn.close();
    }
  } finally {
    await gw.close();
  }
});
