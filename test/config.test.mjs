import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseGatewayConfig } from '../dist/mcp-gateway/config.js';
import { tempDir, writeEnvFile } from './helpers.mjs';

function baseConfig(dir, extra = {}) {
  const envFile = writeEnvFile(path.join(dir, 'control.env'), {
    FORGEBOT_MCP_CONTROL_TOKEN: 'control-token-0123456789',
  });
  return {
    listen: { host: '127.0.0.1', port: 8090, path: '/mcp' },
    state_dir: path.join(dir, 'state'),
    audit_log: path.join(dir, 'audit.jsonl'),
    control: {
      socket_path: path.join(dir, 'control.sock'),
      socket_mode: '0600',
      token_env_file: envFile,
      token_env: 'FORGEBOT_MCP_CONTROL_TOKEN',
    },
    nodes: [
      {
        id: 'blender-01',
        capabilities: ['blender'],
        upstreams: { blender: { url: 'http://127.0.0.1:9001/mcp' } },
      },
    ],
    ...extra,
  };
}

test('config validation rejects secrets in config, open env files, non-loopback listen and bad permissions', () => {
  const dir = tempDir();
  const ok = parseGatewayConfig(baseConfig(dir));
  assert.equal(ok.nodes[0].id, 'blender-01');
  assert.equal(ok.secrets.control_token, 'control-token-0123456789');

  // Inline secret-like / unknown fields are rejected.
  const withInlineSecret = baseConfig(dir);
  withInlineSecret.nodes[0].password = 'inline-secret';
  assert.throws(() => parseGatewayConfig(withInlineSecret), /ismeretlen/i);

  // Env files must be 0600.
  const openEnv = baseConfig(dir);
  fs.chmodSync(openEnv.control.token_env_file, 0o644);
  assert.throws(() => parseGatewayConfig(openEnv), /0600/);
  fs.chmodSync(openEnv.control.token_env_file, 0o600);

  // Only loopback listen is allowed.
  const publicListen = baseConfig(dir);
  publicListen.listen.host = '0.0.0.0';
  assert.throws(() => parseGatewayConfig(publicListen), /loopback/i);

  // ask/plan cannot be granted Blender or writes.
  const badPerm = baseConfig(dir, {
    permissions: { default: { ask: ['blender.render'] } },
  });
  assert.throws(() => parseGatewayConfig(badPerm), /csak olvasó CodeWalker/);

  const unknownTool = baseConfig(dir, {
    permissions: { default: { pr: ['codewalker.nope'] } },
  });
  assert.throws(() => parseGatewayConfig(unknownTool), /ismeretlen eszköz/i);

  // Artifact secrets must come from a referenced 0600 env file.
  const artifactNode = {
    id: 'art-01',
    capabilities: ['artifacts'],
    artifact: {
      host: 'sftp.example',
      username: 'u',
      password_env: 'SFTP_PASSWORD',
      remote_root: '/srv/artifacts',
    },
  };
  assert.throws(
    () => parseGatewayConfig(baseConfig(dir, { nodes: [artifactNode] })),
    /env_file/
  );
  const artifactEnv = writeEnvFile(path.join(dir, 'sftp.env'), { SFTP_PASSWORD: 'pw' });
  const artifactOk = parseGatewayConfig(
    baseConfig(dir, {
      nodes: [
        {
          ...artifactNode,
          artifact: { ...artifactNode.artifact, env_file: artifactEnv },
        },
      ],
    })
  );
  assert.equal(artifactOk.secrets.artifact_env['art-01'].SFTP_PASSWORD, 'pw');
  assert.ok(!JSON.stringify(artifactOk.permissions).includes('pw'));
});

test('example gateway and profile configs contain no inline secrets', () => {
  const example = JSON.parse(
    fs.readFileSync(new URL('../config/mcp-gateway.example.json', import.meta.url), 'utf8')
  );
  const walk = (obj, keyPath = []) => {
    if (!obj || typeof obj !== 'object') return;
    for (const [k, v] of Object.entries(obj)) {
      const p = [...keyPath, k].join('.');
      if (typeof v === 'string' && /^(password|passwd|secret|token|api_key|private_key)$/i.test(k)) {
        assert.fail(`inline secret field in example config: ${p}`);
      }
      if (typeof v === 'object') walk(v, [...keyPath, k]);
    }
  };
  walk(example);

  const profiles = JSON.parse(
    fs.readFileSync(new URL('../config/profiles.example.json', import.meta.url), 'utf8')
  );
  assert.ok(Object.values(profiles.profiles).every((p) => p.mcp && p.mcp.enabled === false));
});
