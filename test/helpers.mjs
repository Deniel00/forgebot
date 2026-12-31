import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

export function tempDir(prefix = 'forgebot-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeEnvFile(filePath, vars) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body = Object.entries(vars)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  fs.writeFileSync(filePath, body + '\n', { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
  return filePath;
}

export async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

export async function startMockUpstream({ name = 'mock', tools = [], handler }) {
  let currentHandler = handler ?? (async () => ({ content: [{ type: 'text', text: 'ok' }] }));
  let currentTools = tools;
  const server = http.createServer(async (req, res) => {
    try {
      const mcp = new Server(
        { name, version: '1.0.0' },
        { capabilities: { tools: {} } }
      );
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: currentTools.map((t) =>
          typeof t === 'string'
            ? { name: t, inputSchema: { type: 'object', properties: {} } }
            : t
        ),
      }));
      mcp.setRequestHandler(CallToolRequestSchema, async (request) => currentHandler(request.params));
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => void mcp.close().catch(() => {}));
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err?.message ?? err) }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    setHandler(fn) {
      currentHandler = fn;
    },
    setTools(t) {
      currentTools = t;
    },
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

export async function makeGatewayFiles(dir, opts) {
  const controlToken = opts.controlToken ?? 'control-token-0123456789';
  const controlEnvFile = writeEnvFile(path.join(dir, 'control.env'), {
    FORGEBOT_MCP_CONTROL_TOKEN: controlToken,
  });
  const port = opts.port ?? (await getFreePort());
  const socketPath = opts.socketPath ?? path.join(dir, 'control.sock');
  const auditLog = opts.auditLog ?? path.join(dir, 'audit.jsonl');
  const stateDir = opts.stateDir ?? path.join(dir, 'state');
  const nodes = (opts.nodes ?? []).map((node) => ({ ...node }));
  const config = {
    listen: { host: '127.0.0.1', port, path: '/mcp' },
    state_dir: stateDir,
    audit_log: auditLog,
    control: {
      socket_path: socketPath,
      socket_mode: '0600',
      token_env_file: controlEnvFile,
      token_env: 'FORGEBOT_MCP_CONTROL_TOKEN',
    },
    token: opts.token ?? { ttl_sec: 120, max_lifetime_sec: 900, sliding: true },
    session: opts.session ?? { heartbeat_timeout_sec: 30, max_session_sec: 3600 },
    nodes,
    permissions: opts.permissions ?? {},
    artifacts: opts.artifacts,
    request_timeout_sec: opts.request_timeout_sec ?? 10,
  };
  const configPath = path.join(dir, 'gateway.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  return { configPath, config, port, socketPath, controlToken, auditLog, stateDir, controlEnvFile };
}

export async function writeGatewayConfig(dir, config) {
  const configPath = path.join(dir, 'gateway.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  return configPath;
}

export async function connectMcp(url, token) {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
    },
  });
  const client = new Client({ name: 'forgebot-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport, { timeout: 5000 });
  return {
    client,
    close: () => client.close(),
  };
}

export function resultText(result) {
  const content = result?.content ?? [];
  return content
    .map((c) => (c && typeof c === 'object' && 'text' in c ? String(c.text) : ''))
    .join('\n');
}

export async function wait(ms) {
  await new Promise((r) => setTimeout(r, ms));
}
