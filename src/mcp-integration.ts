/**
 * Worker-oldali MCP integráció.
 *
 * Ez a modul szándékosan NEM importál semmilyen gateway-modult és nem használja
 * az MCP SDK-t: csak a gateway worker számára fenntartott Unix-socket
 * vezérlőcsatornáját hívja sima HTTP-vel. A token soha nem kerül parancssorba,
 * naplóba vagy örökölt környezeti változóba, csak egy 0600 jogú ideiglenes
 * konfigurációs fájlba.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type { JobMode, McpProfileConfig, RunnerConfig } from './types.js';

export const DEFAULT_MCP_CONTROL_SOCKET = '/run/forgebot-mcp-gateway/control.sock';
export const DEFAULT_MCP_SERVER_URL = 'http://127.0.0.1:8090/mcp';
export const DEFAULT_MCP_CONTROL_TOKEN_ENV = 'FORGEBOT_MCP_CONTROL_TOKEN';

export function isMcpSupported(runner: RunnerConfig): boolean {
  if (runner.adapter === 'claude') return true;
  if (runner.adapter === 'ori' && (runner.harness ?? 'ori-code') === 'claude') return true;
  return false;
}

export function mcpRuntimeKeys(mcp: McpProfileConfig): string[] {
  const envName = mcp.control_token_env || DEFAULT_MCP_CONTROL_TOKEN_ENV;
  return [envName];
}

interface ControlResponse {
  status: number;
  body: string;
}

export function controlRequest(opts: {
  socketPath: string;
  method: 'GET' | 'POST';
  urlPath: string;
  token: string;
  body?: unknown;
  timeoutMs?: number;
  requestFn?: ControlRequestFn;
}): Promise<ControlResponse> {
  const impl = opts.requestFn ?? defaultControlRequest;
  return impl(opts);
}

export type ControlRequestFn = (opts: {
  socketPath: string;
  method: 'GET' | 'POST';
  urlPath: string;
  token: string;
  body?: unknown;
  timeoutMs?: number;
}) => Promise<ControlResponse>;

function defaultControlRequest(opts: {
  socketPath: string;
  method: 'GET' | 'POST';
  urlPath: string;
  token: string;
  body?: unknown;
  timeoutMs?: number;
}): Promise<ControlResponse> {
  return new Promise<ControlResponse>((resolve, reject) => {
    const payload = opts.body === undefined ? '' : JSON.stringify(opts.body);
    const headers: Record<string, string | number> = {
      Authorization: `Bearer ${opts.token}`,
      Accept: 'application/json',
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request(
      {
        socketPath: opts.socketPath,
        path: opts.urlPath,
        method: opts.method,
        headers,
        timeout: opts.timeoutMs ?? 5000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('control request timeout'));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export interface PrepareMcpOptions {
  profileName: string;
  jobId: string;
  mode: JobMode;
  workspaceDir: string;
  runner: RunnerConfig;
  mcp: McpProfileConfig;
  env?: NodeJS.ProcessEnv;
  deadlineAt?: number;
  scratchDir?: string;
  requestFn?: ControlRequestFn;
}

export interface McpPreparedSession {
  sessionId: string;
  mcpConfigPath: string;
  tempDir: string;
  controlTokenEnv: string;
  serverUrl: string;
  expiresAt: number;
  close(): Promise<void>;
}

function safeParseJson(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function safeUnlinkFile(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {}
}

export async function prepareMcpSession(
  opts: PrepareMcpOptions
): Promise<McpPreparedSession | null> {
  const { mcp, runner } = opts;
  if (!mcp?.enabled) return null;

  const required = mcp.required === true;
  const adapterLabel =
    runner.adapter === 'ori' ? `ori/${runner.harness ?? 'ori-code'}` : runner.adapter;

  if (!isMcpSupported(runner)) {
    if (required) {
      throw new Error(
        `MCP kötelező ehhez a profilhoz, de a(z) ${adapterLabel} adapter nem támogatja ellenőrzötten az MCP-klienst; a job nem indul el.`
      );
    }
    return null;
  }

  const env = opts.env ?? process.env;
  const controlTokenEnv = mcp.control_token_env || DEFAULT_MCP_CONTROL_TOKEN_ENV;
  const controlToken = env[controlTokenEnv];
  if (!controlToken) {
    const msg = `Hiányzó MCP vezérlő token env: ${controlTokenEnv}`;
    if (required) throw new Error(`${msg}; a kötelező MCP-s job nem indul el.`);
    console.error(`[mcp-integration] ${msg}; a job MCP nélkül indul.`);
    return null;
  }

  const socketPath = mcp.control_socket || env.FORGEBOT_MCP_CONTROL_SOCKET || DEFAULT_MCP_CONTROL_SOCKET;
  const serverUrl = mcp.server_url || env.FORGEBOT_MCP_GATEWAY_URL || DEFAULT_MCP_SERVER_URL;
  const nowSec = Math.floor(Date.now() / 1000);
  const deadlineAt =
    opts.deadlineAt ??
    nowSec + (runner.timeout_sec ?? 300) + (mcp.deadline_margin_sec ?? 120);

  let created: ControlResponse;
  try {
    created = await controlRequest({
      socketPath,
      method: 'POST',
      urlPath: '/v1/sessions',
      token: controlToken,
      body: {
        job_id: opts.jobId,
        profile: opts.profileName,
        mode: opts.mode,
        workspace_dir: opts.workspaceDir,
        deadline_at: deadlineAt,
      },
      timeoutMs: 5000,
      requestFn: opts.requestFn,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const msg = `MCP gateway nem elérhető (${reason}).`;
    if (required) throw new Error(`${msg} A kötelező MCP-s job nem indul el.`);
    console.error(`[mcp-integration] ${msg} A job MCP nélkül indul.`);
    return null;
  }

  const parsed = safeParseJson(created.body);
  if (
    created.status < 200 ||
    created.status >= 300 ||
    !parsed ||
    typeof parsed.session_id !== 'string' ||
    typeof parsed.token !== 'string'
  ) {
    const reason = parsed && typeof parsed.error === 'string' ? parsed.error : `HTTP ${created.status}`;
    const msg = `MCP gateway munkamenet létrehozás sikertelen (${reason}).`;
    if (required) throw new Error(`${msg} A kötelező MCP-s job nem indul el.`);
    console.error(`[mcp-integration] ${msg} A job MCP nélkül indul.`);
    return null;
  }

  const sessionId = parsed.session_id;
  const agentToken = parsed.token;
  const expiresAt =
    typeof parsed.expires_at === 'number' ? parsed.expires_at : nowSec + 120;
  const configuredServerUrl = serverUrl;
  const effectiveServerUrl =
    typeof parsed.server_url === 'string' &&
    /^https?:\/\//.test(parsed.server_url)
      ? parsed.server_url
      : configuredServerUrl;

  let tempDir = '';
  let mcpConfigPath = '';
  try {
    const base = opts.scratchDir ?? os.tmpdir();
    tempDir = fs.mkdtempSync(path.join(base, 'forgebot-mcp-'));
    fs.chmodSync(tempDir, 0o700);
    mcpConfigPath = path.join(tempDir, 'mcp.json');
    const config = {
      mcpServers: {
        forgebot: {
          type: 'http',
          url: effectiveServerUrl,
          headers: {
            Authorization: `Bearer ${agentToken}`,
          },
        },
      },
    };
    const fd = fs.openSync(mcpConfigPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(config), { encoding: 'utf8' });
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    if (opts.runner.agent_uid !== undefined) {
      // Az agent külön identitással fut: a 0600 fájl tulajdonosa az agent,
      // a szülőkönyvtár csak átjárható (0711), listázni nem lehet.
      fs.chownSync(mcpConfigPath, opts.runner.agent_uid, opts.runner.agent_gid ?? -1);
      fs.chmodSync(tempDir, 0o711);
    }
  } catch (err) {
    safeUnlinkFile(mcpConfigPath);
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
    try {
      await controlRequest({
        socketPath,
        method: 'POST',
        urlPath: `/v1/sessions/${encodeURIComponent(sessionId)}/close`,
        token: controlToken,
        timeoutMs: 2000,
        requestFn: opts.requestFn,
      });
    } catch {}
    const msg = `MCP konfigurációs fájl létrehozása sikertelen: ${err instanceof Error ? err.message : String(err)}`;
    if (required) throw new Error(msg);
    console.error(`[mcp-integration] ${msg}; a job MCP nélkül indul.`);
    return null;
  }

  let closed = false;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  const heartbeatIntervalMs = Math.max(
    1000,
    (mcp.heartbeat_interval_sec ?? 10) * 1000
  );
  let heartbeatWarned = false;
  const heartbeat = async () => {
    try {
      const res = await controlRequest({
        socketPath,
        method: 'POST',
        urlPath: `/v1/sessions/${encodeURIComponent(sessionId)}/heartbeat`,
        token: controlToken,
        timeoutMs: 3000,
        requestFn: opts.requestFn,
      });
      if (res.status >= 400 && !heartbeatWarned) {
        heartbeatWarned = true;
        console.error(`[mcp-integration] MCP heartbeat hiba (HTTP ${res.status}).`);
      }
    } catch {
      if (!heartbeatWarned) {
        heartbeatWarned = true;
        console.error('[mcp-integration] MCP heartbeat nem elérhető.');
      }
    }
  };
  heartbeatTimer = setInterval(() => void heartbeat(), heartbeatIntervalMs);
  heartbeatTimer.unref?.();

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    try {
      await controlRequest({
        socketPath,
        method: 'POST',
        urlPath: `/v1/sessions/${encodeURIComponent(sessionId)}/close`,
        token: controlToken,
        timeoutMs: 2000,
        requestFn: opts.requestFn,
      });
    } catch {}
    safeUnlinkFile(mcpConfigPath);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {}
  };

  return {
    sessionId,
    mcpConfigPath,
    tempDir,
    controlTokenEnv,
    serverUrl: effectiveServerUrl,
    expiresAt,
    close,
  };
}

export function scrubAgentEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraKeys: string[] = []
): NodeJS.ProcessEnv {
  const scrub = new Set(extraKeys);
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (scrub.has(key)) continue;
    if (/^FORGEBOT_MCP_/i.test(key)) continue;
    out[key] = value;
  }
  return out;
}

export function randomToken(bytes = 24): string {
  return crypto.randomBytes(bytes).toString('base64url');
}
