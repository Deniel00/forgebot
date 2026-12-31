import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type Database from 'better-sqlite3';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { AuditLogger, type AuditEntry } from './audit.js';
import { ArtifactError, ArtifactService } from './artifacts.js';
import { loadGatewayConfig } from './config.js';
import { openGatewayDb } from './db.js';
import { IdempotencyStore } from './idempotency.js';
import { LeaseError, LeaseService } from './leases.js';
import {
  TOOL_BY_ID,
  allowedTools,
  isJobMode,
  isToolAllowed,
  type CanonicalTool,
} from './policy.js';
import { SessionError, SessionService } from './sessions.js';
import { UpstreamError, UpstreamManager } from './upstream.js';
import { constantTimeEqual } from './tokens.js';
import type { GatewayConfig, JobMode, SessionRecord, TokenAuthContext } from './types.js';

export const GATEWAY_VER = '0.1.0';

class ToolCallError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
  }
}

function jsonErrorResult(message: string) {
  return {
    content: [{ type: 'text' as const, text: message }],
    isError: true,
  };
}

function jsonResult(payload: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    isError: false,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readRequestBody(req: http.IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new SessionError('Kérés törzse túl nagy.', 'body_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
  });
  res.end(data);
}

function extractBearerToken(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (!auth) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  return m ? m[1] : null;
}

function lookupGid(groupName: string): number | null {
  try {
    const out = execFileSync('getent', ['group', groupName], { encoding: 'utf8' }).trim();
    const parts = out.split(':');
    const gid = Number(parts[2]);
    return Number.isInteger(gid) ? gid : null;
  } catch {
    return null;
  }
}

export interface GatewayHandle {
  config: GatewayConfig;
  port: number;
  controlSocket: string;
  services: {
    db: Database.Database;
    leases: LeaseService;
    sessions: SessionService;
    upstreams: UpstreamManager;
    idempotency: IdempotencyStore;
    artifacts: ArtifactService;
  };
  reload(): { ok: true } | { ok: false; error: string };
  close(): Promise<void>;
}

export async function startGateway(
  configPath: string,
  opts?: { sftpFactory?: ConstructorParameters<typeof ArtifactService>[2] }
): Promise<GatewayHandle> {
  let config = loadGatewayConfig(configPath);
  const getConfig = () => config;
  const initialConfig = config;

  const db = openGatewayDb(initialConfig.state_dir);
  let audit = new AuditLogger(initialConfig.audit_log);
  const leases = new LeaseService(db, getConfig);
  const sessions = new SessionService(db, getConfig, leases);
  const upstreams = new UpstreamManager(getConfig);
  const idempotency = new IdempotencyStore(db);
  const artifacts = new ArtifactService(db, getConfig, opts?.sftpFactory);

  const recordAudit = (entry: AuditEntry, required = false): void => {
    if (required) {
      audit.append(entry);
      return;
    }
    audit.appendBestEffort(entry, (err) => {
      console.error(`[mcp-gateway] audit írás sikertelen: ${err instanceof Error ? err.message : String(err)}`);
    });
  };

  const sweeper = setInterval(() => {
    try {
      sessions.sweepExpired();
    } catch (err) {
      console.error(`[mcp-gateway] lease sweep hiba: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, 1000);
  sweeper.unref?.();

  const advertisedForCapability = async (
    cfg: GatewayConfig,
    capability: string
  ): Promise<Set<string>> => {
    const names = new Set<string>();
    const nodes = cfg.nodes.filter(
      (n) => n.capabilities.includes(capability) && n.upstreams?.[capability]
    );
    const results = await Promise.all(
      nodes.map((n) => upstreams.listAdvertisedTools(n.id, capability))
    );
    for (const list of results) {
      for (const name of list) names.add(name);
    }
    return names;
  };

  const buildToolList = async (session: SessionRecord) => {
    const cfg = getConfig();
    if (!isJobMode(session.mode)) return [];
    const canonical = allowedTools(cfg, session.profile, session.mode);
    const [codewalkerNames, blenderNames] = await Promise.all([
      advertisedForCapability(cfg, 'codewalker'),
      advertisedForCapability(cfg, 'blender'),
    ]);
    const hasArtifactNode = cfg.nodes.some((n) => n.artifact);
    return canonical
      .filter((tool: CanonicalTool) => {
        if (tool.kind === 'artifact') return hasArtifactNode;
        if (!tool.capability || !tool.upstreamTool) return false;
        const names = tool.capability === 'codewalker' ? codewalkerNames : blenderNames;
        return names.has(tool.upstreamTool);
      })
      .map((tool) => ({
        name: tool.id,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }));
  };

  const pickUpstreamNode = (cfg: GatewayConfig, capability: string): string => {
    const node = cfg.nodes.find(
      (n) => n.capabilities.includes(capability) && n.upstreams?.[capability]
    );
    if (!node) {
      throw new ToolCallError(
        `Nincs konfigurált ${capability} upstream node.`,
        'no_upstream_node'
      );
    }
    return node.id;
  };

  const pickArtifactNode = (cfg: GatewayConfig, session: SessionRecord): string => {
    if (session.node_id) {
      const pinned = cfg.nodes.find((n) => n.id === session.node_id);
      if (!pinned || !pinned.artifact) {
        throw new ToolCallError(
          `A munkamenethez rögzített node (${session.node_id}) nem rendelkezik artifact konfigurációval.`,
          'pinned_node_unavailable'
        );
      }
      return pinned.id;
    }
    const node = cfg.nodes.find((n) => n.capabilities.includes('artifacts') && n.artifact);
    if (!node) {
      throw new ToolCallError('Nincs artifact node konfigurálva.', 'no_artifact_node');
    }
    return node.id;
  };

  const ensureToolAdvertised = async (
    cfg: GatewayConfig,
    nodeId: string,
    capability: string,
    tool: CanonicalTool
  ): Promise<void> => {
    if (!tool.upstreamTool) return;
    const advertised = await upstreams.listAdvertisedTools(nodeId, capability);
    if (!advertised.includes(tool.upstreamTool)) {
      throw new ToolCallError(
        `Az upstream nem hirdeti a(z) ${tool.id} eszközt ezen a node-on (${nodeId}).`,
        'tool_not_advertised'
      );
    }
  };

  const parseIdempotencyKey = (args: Record<string, unknown>): string => {
    const key = args.idempotency_key;
    if (typeof key !== 'string' || key.trim() === '' || key.length > 200) {
      throw new ToolCallError(
        'Író művelethez kötelező nem üres idempotency_key (max 200 karakter).',
        'missing_idempotency_key'
      );
    }
    return key;
  };

  const stripGatewayArgs = (args: Record<string, unknown>): Record<string, unknown> => {
    const { idempotency_key: _ignored, ...rest } = args;
    return rest;
  };

  const artifactResultFromOp = (opResultJson: string): unknown => JSON.parse(opResultJson);

  const handleArtifactPush = async (
    session: SessionRecord,
    nodeId: string,
    tool: CanonicalTool,
    args: Record<string, unknown>
  ): Promise<{ result: unknown; opState: string }> => {
    const key = parseIdempotencyKey(args);
    const relSource = args.path;
    if (typeof relSource !== 'string') {
      throw new ToolCallError('path: string szükséges.', 'invalid_argument');
    }
    const relDest =
      args.artifact_path === undefined ? relSource : String(args.artifact_path);

    const existing = idempotency.findByKey(session.job_id, tool.id, key);
    if (existing && existing.state === 'succeeded' && existing.result_json) {
      return { result: artifactResultFromOp(existing.result_json), opState: 'replay' };
    }
    if (existing && (existing.state === 'running' || existing.state === 'pending')) {
      throw new ToolCallError('A művelet már folyamatban van; nem indul újra.', 'in_progress');
    }

    // Compute local content hash/size via a safe local path check before write intent.
    const localInfo = await artifacts.describeLocalFile(
      session.workspace_dir,
      relSource,
      nodeId
    );

    if (existing && (existing.state === 'unknown' || existing.state === 'resolved')) {
      if (
        existing.content_sha256 &&
        existing.content_size !== null &&
        (existing.content_sha256 !== localInfo.sha256 || existing.content_size !== localInfo.size)
      ) {
        throw new ToolCallError(
          'Az idempotencia-kulcshoz eltérő tartalom tartozik; az egyeztetés elutasítva.',
          'idempotency_conflict'
        );
      }
      let matches = false;
      try {
        matches = await artifacts.remoteMatches(
          nodeId,
          session.job_id,
          relDest,
          localInfo.sha256,
          localInfo.size
        );
      } catch (err) {
        if (err instanceof ArtifactError && err.code === 'symlink_rejected') throw err;
        matches = false;
      }
      if (matches) {
        const payload = {
          path: relSource,
          artifact_path: relDest,
          size: localInfo.size,
          sha256: localInfo.sha256,
        };
        idempotency.markSucceeded(existing.id, JSON.stringify(payload));
        return { result: payload, opState: 'reconciled' };
      }
      // Remote target is absent or does not match; content-addressed upload is safe to retry.
    }

    recordAudit(
      {
        event: 'write_intent',
        job_id: session.job_id,
        session_id: session.id,
        profile: session.profile,
        mode: session.mode,
        tool: tool.id,
        decision: 'allow',
        node_id: nodeId,
        artifact_path: relDest,
        artifact_size: localInfo.size,
        artifact_sha256: localInfo.sha256,
      },
      true
    );

    let op = existing;
    if (!op) {
      const created = idempotency.createOp({
        session_id: session.id,
        job_id: session.job_id,
        tool: tool.id,
        idempotency_key: key,
        node_id: nodeId,
        fencing: null,
        content_sha256: localInfo.sha256,
        content_size: localInfo.size,
      });
      op = created.op;
      if (!created.created) {
        if (op.state === 'succeeded' && op.result_json) {
          return { result: artifactResultFromOp(op.result_json), opState: 'replay' };
        }
        if (op.state === 'unknown' || op.state === 'resolved') {
          throw new ToolCallError(
            'A művelet kimenete bizonytalan; egyeztetés szükséges.',
            'outcome_unknown'
          );
        }
        throw new ToolCallError('A művelet már folyamatban van; nem indul újra.', 'in_progress');
      }
    }
    idempotency.markRunning(op.id, nodeId, 0);
    try {
      const res = await artifacts.push(session, nodeId, stripGatewayArgs(args));
      idempotency.markSucceeded(op.id, JSON.stringify(res));
      return { result: res, opState: 'ok' };
    } catch (err) {
      const code = err instanceof ArtifactError ? err.code : 'artifact_error';
      idempotency.markUnknown(op.id, code);
      throw err;
    }
  };

  const executeToolCall = async (
    auth: TokenAuthContext,
    toolName: string,
    rawArgs: unknown
  ): Promise<{ result: Record<string, unknown>; audit: Partial<AuditEntry> }> => {
    const start = Date.now();
    const cfg = getConfig();
    const session = auth.session;
    const args = isPlainObject(rawArgs) ? rawArgs : {};

    const tool = TOOL_BY_ID.get(toolName);
    if (!tool || !isToolAllowed(cfg, session.profile, session.mode, toolName)) {
      recordAudit({
        event: 'tool_call',
        job_id: session.job_id,
        session_id: session.id,
        profile: session.profile,
        mode: session.mode,
        tool: toolName.slice(0, 200),
        decision: 'deny',
        result: tool ? 'forbidden_tool' : 'unknown_tool',
        duration_ms: Date.now() - start,
        reason: tool ? 'permission_denied' : 'unknown_tool',
      });
      return {
        result: jsonErrorResult(
          tool
            ? `A(z) ${toolName} eszköz nem engedélyezett ehhez a profilhoz/módhoz.`
            : `Ismeretlen eszköz: ${toolName}`
        ),
        audit: {},
      };
    }

    try {
      if (tool.kind === 'artifact') {
        const nodeId = pickArtifactNode(cfg, session);
        if (tool.id === 'artifacts.push') {
          try {
            const pushed = await handleArtifactPush(session, nodeId, tool, args);
            const payload = pushed.result as {
              artifact_path?: string;
              size?: number;
              sha256?: string;
            };
            return {
              result: jsonResult(pushed.result),
              audit: {
                node_id: nodeId,
                artifact_path: payload.artifact_path ?? null,
                artifact_size: payload.size ?? null,
                artifact_sha256: payload.sha256 ?? null,
              },
            };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const code = err instanceof ToolCallError ? err.code : err instanceof ArtifactError ? err.code : 'artifact_error';
            recordAudit({
              event: 'tool_call',
              job_id: session.job_id,
              session_id: session.id,
              profile: session.profile,
              mode: session.mode,
              tool: tool.id,
              decision: 'error',
              result: code,
              duration_ms: Date.now() - start,
              node_id: nodeId,
              reason: msg,
            });
            return { result: jsonErrorResult(msg), audit: {} };
          }
        }
        // artifacts.pull (read)
        try {
          const pulled = await artifacts.pull(session, nodeId, args);
          return {
            result: jsonResult(pulled),
            audit: {
              node_id: nodeId,
              artifact_path: pulled.artifact_path,
              artifact_size: pulled.size,
              artifact_sha256: pulled.sha256,
            },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = err instanceof ArtifactError ? err.code : 'artifact_error';
          recordAudit({
            event: 'tool_call',
            job_id: session.job_id,
            session_id: session.id,
            profile: session.profile,
            mode: session.mode,
            tool: tool.id,
            decision: 'error',
            result: code,
            duration_ms: Date.now() - start,
            node_id: nodeId,
            reason: msg,
          });
          return { result: jsonErrorResult(msg), audit: {} };
        }
      }

      // Upstream-backed tools (CodeWalker / Blender)
      let nodeId: string;
      let fencing: number | null = null;
      if (tool.kind === 'blender') {
        const lease = leases.acquireForSession(session.id, session.job_id, 'blender');
        nodeId = lease.node_id;
        fencing = lease.fencing;
      } else {
        nodeId = pickUpstreamNode(cfg, 'codewalker');
      }
      const capability = tool.capability ?? 'codewalker';
      await ensureToolAdvertised(cfg, nodeId, capability, tool);

      if (tool.access === 'write') {
        const key = parseIdempotencyKey(args);
        const existing = idempotency.findByKey(session.job_id, tool.id, key);
        if (existing) {
          if (existing.state === 'succeeded' && existing.result_json) {
            return {
              result: JSON.parse(existing.result_json) as Record<string, unknown>,
              audit: { node_id: existing.node_id, fencing: existing.fencing },
            };
          }
          recordAudit({
            event: 'tool_call',
            job_id: session.job_id,
            session_id: session.id,
            profile: session.profile,
            mode: session.mode,
            tool: tool.id,
            decision: 'deny',
            result:
              existing.state === 'unknown' || existing.state === 'resolved'
                ? 'outcome_unknown'
                : 'already_running',
            duration_ms: Date.now() - start,
            node_id: existing.node_id,
            fencing: existing.fencing,
            reason:
              existing.state === 'unknown' || existing.state === 'resolved'
                ? 'write_outcome_unknown_no_retry'
                : 'write_in_progress',
          });
          return {
            result: jsonErrorResult(
              existing.state === 'unknown' || existing.state === 'resolved'
                ? 'A korábbi író művelet kimenete bizonytalan (timeout/megszakadás); automatikus ismétlés tilos, üzemeltetői ellenőrzés szükséges.'
                : 'A korábbi író művelet még folyamatban van; nem indul újra.'
            ),
            audit: {},
          };
        }

        // Audit write intent must succeed before the write starts; if it fails, reject.
        try {
          recordAudit(
            {
              event: 'write_intent',
              job_id: session.job_id,
              session_id: session.id,
              profile: session.profile,
              mode: session.mode,
              tool: tool.id,
              decision: 'allow',
              node_id: nodeId,
              fencing,
            },
            true
          );
        } catch (err) {
          recordAudit({
            event: 'tool_call',
            job_id: session.job_id,
            session_id: session.id,
            profile: session.profile,
            mode: session.mode,
            tool: tool.id,
            decision: 'deny',
            result: 'audit_write_failed',
            duration_ms: Date.now() - start,
            node_id: nodeId,
            fencing,
            reason: err instanceof Error ? err.message : String(err),
          });
          return {
            result: jsonErrorResult('Az auditnapló nem írható; író művelet elutasítva.'),
            audit: {},
          };
        }

        const created = idempotency.createOp({
          session_id: session.id,
          job_id: session.job_id,
          tool: tool.id,
          idempotency_key: key,
          node_id: nodeId,
          fencing,
        });
        if (!created.created) {
          const op = created.op;
          if (op.state === 'succeeded' && op.result_json) {
            return {
              result: JSON.parse(op.result_json) as Record<string, unknown>,
              audit: { node_id: op.node_id, fencing: op.fencing },
            };
          }
          return {
            result: jsonErrorResult(
              op.state === 'unknown' || op.state === 'resolved'
                ? 'A korábbi író művelet kimenete bizonytalan; automatikus ismétlés tilos.'
                : 'A korábbi író művelet még folyamatban van; nem indul újra.'
            ),
            audit: {},
          };
        }
        const op = created.op;
        idempotency.markRunning(op.id, nodeId, fencing ?? 0);
        const forwardArgs = stripGatewayArgs(args);
        try {
          const upstreamRes = await upstreams.callTool(
            nodeId,
            capability,
            tool.upstreamTool!,
            forwardArgs
          );
          idempotency.markSucceeded(op.id, JSON.stringify(upstreamRes));
          return {
            result: upstreamRes as Record<string, unknown>,
            audit: { node_id: nodeId, fencing },
          };
        } catch (err) {
          idempotency.markUnknown(
            op.id,
            err instanceof UpstreamError ? err.kind : 'unknown_error'
          );
          leases.quarantineNode(nodeId, `blender_write_outcome_unknown:${tool.id}`);
          recordAudit({
            event: 'tool_call',
            job_id: session.job_id,
            session_id: session.id,
            profile: session.profile,
            mode: session.mode,
            tool: tool.id,
            decision: 'error',
            result: err instanceof UpstreamError ? err.kind : 'unknown_error',
            duration_ms: Date.now() - start,
            node_id: nodeId,
            fencing,
            reason: err instanceof Error ? err.message : String(err),
          });
          return {
            result: jsonErrorResult(
              'Az író művelet kimenete bizonytalan (timeout/megszakadás). A node karanténba került; ismétlés tilos, üzemeltetői ellenőrzés szükséges.'
            ),
            audit: {},
          };
        }
      }

      // Read-only upstream call
      const forwardArgs = stripGatewayArgs(args);
      const upstreamRes = await upstreams.callTool(
        nodeId,
        capability,
        tool.upstreamTool!,
        forwardArgs
      );
      return {
        result: upstreamRes as Record<string, unknown>,
        audit: { node_id: nodeId, fencing },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const code =
        err instanceof ToolCallError
          ? err.code
          : err instanceof LeaseError
          ? err.code
          : err instanceof UpstreamError
          ? err.kind
          : 'internal_error';
      recordAudit({
        event: 'tool_call',
        job_id: session.job_id,
        session_id: session.id,
        profile: session.profile,
        mode: session.mode,
        tool: tool.id,
        decision: 'error',
        result: code,
        duration_ms: Date.now() - start,
        reason: msg,
      });
      return { result: jsonErrorResult(msg), audit: {} };
    }
  };

  // --- MCP HTTP server ---
  const mcpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      if (url.pathname !== config.listen.path) {
        sendJson(res, 404, { error: 'not_found' });
        return;
      }
      const token = extractBearerToken(req);
      const auth = token ? sessions.authenticateToken(token) : null;
      if (!auth) {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'WWW-Authenticate': 'Bearer realm="forgebot-mcp"',
        });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }

      const server = new Server(
        { name: 'forgebot-mcp-gateway', version: GATEWAY_VER },
        { capabilities: { tools: {} } }
      );
      server.setRequestHandler(ListToolsRequestSchema, async () => {
        const tools = await buildToolList(auth.session);
        return { tools };
      });
      server.setRequestHandler(CallToolRequestSchema, async (request) => {
        const start = Date.now();
        const params = request.params;
        const toolName = String(params?.name ?? '');
        const { result, audit: extra } = await executeToolCall(
          auth,
          toolName,
          params?.arguments
        );
        if (Object.keys(extra).length > 0) {
          recordAudit({
            event: 'tool_call',
            job_id: auth.session.job_id,
            session_id: auth.session.id,
            profile: auth.session.profile,
            mode: auth.session.mode,
            tool: toolName.slice(0, 200),
            decision: 'allow',
            result: (result as { isError?: boolean }).isError ? 'tool_error' : 'ok',
            duration_ms: Date.now() - start,
            ...extra,
          });
        }
        return result as never;
      });

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => {
        void server.close().catch(() => {});
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'internal_error' });
      } else {
        res.end();
      }
      console.error(`[mcp-gateway] MCP kérés hiba: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  await new Promise<void>((resolve, reject) => {
    mcpServer.once('error', reject);
    mcpServer.listen(config.listen.port, config.listen.host, () => resolve());
  });

  // --- Control Unix socket server ---
  const controlServer = http.createServer(async (req, res) => {
    try {
      const cfg = getConfig();
      const token = extractBearerToken(req);
      if (!token || !constantTimeEqual(token, cfg.secrets.control_token)) {
        sendJson(res, 401, { error: 'unauthorized' });
        return;
      }
      const url = new URL(req.url ?? '/', 'http://unix');
      const pathname = url.pathname;

      if (req.method === 'GET' && pathname === '/v1/health') {
        sendJson(res, 200, { ok: true, version: GATEWAY_VER });
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/reload') {
        const r = reload();
        sendJson(res, r.ok ? 200 : 400, r);
        return;
      }

      if (req.method === 'POST' && pathname === '/v1/sessions') {
        const body = JSON.parse((await readRequestBody(req)) || '{}') as Record<string, unknown>;
        const result = sessions.createSession({
          job_id: String(body.job_id ?? ''),
          profile: String(body.profile ?? ''),
          mode: body.mode as JobMode,
          workspace_dir: String(body.workspace_dir ?? ''),
          deadline_at:
            typeof body.deadline_at === 'number' ? Math.floor(body.deadline_at) : undefined,
        });
        recordAudit({
          event: 'session',
          job_id: String(body.job_id ?? ''),
          session_id: result.session_id,
          profile: String(body.profile ?? ''),
          mode: String(body.mode ?? ''),
          decision: 'allow',
          result: 'created',
        });
        sendJson(res, 201, {
          session_id: result.session_id,
          token: result.token,
          expires_at: result.expires_at,
          deadline_at: result.deadline_at,
          server_url: `http://${cfg.listen.host}:${cfg.listen.port}${cfg.listen.path}`,
        });
        return;
      }

      const heartbeatMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)\/heartbeat$/.exec(pathname);
      if (req.method === 'POST' && heartbeatMatch) {
        await readRequestBody(req);
        const result = sessions.heartbeat(heartbeatMatch[1]);
        sendJson(res, 200, result);
        return;
      }

      const closeMatch = /^\/v1\/sessions\/([A-Za-z0-9_-]+)\/close$/.exec(pathname);
      if (req.method === 'POST' && closeMatch) {
        await readRequestBody(req);
        const session = sessions.getSession(closeMatch[1]);
        sessions.closeSession(closeMatch[1]);
        recordAudit({
          event: 'session',
          job_id: session?.job_id,
          session_id: closeMatch[1],
          profile: session?.profile,
          mode: session?.mode,
          decision: 'allow',
          result: 'closed',
        });
        sendJson(res, 200, { ok: true });
        return;
      }

      const clearMatch = /^\/v1\/admin\/nodes\/([A-Za-z0-9_.-]+)\/clear-quarantine$/.exec(pathname);
      if (req.method === 'POST' && clearMatch) {
        await readRequestBody(req);
        leases.clearQuarantine(clearMatch[1]);
        recordAudit({
          event: 'admin',
          node_id: clearMatch[1],
          decision: 'allow',
          result: 'quarantine_cleared',
        });
        sendJson(res, 200, { ok: true });
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      const code =
        err instanceof SessionError
          ? err.code
          : err instanceof LeaseError
          ? err.code
          : 'error';
      const status = code === 'session_not_found' ? 404 : 400;
      sendJson(res, status, {
        error: err instanceof Error ? err.message : String(err),
        code,
      });
    }
  });

  const controlSocket = config.control.socket_path;
  fs.mkdirSync(path.dirname(controlSocket), { recursive: true, mode: 0o700 });
  try {
    fs.unlinkSync(controlSocket);
  } catch {}
  await new Promise<void>((resolve, reject) => {
    controlServer.once('error', reject);
    controlServer.listen(controlSocket, () => resolve());
  });
  try {
    const mode = config.control.socket_mode ? parseInt(config.control.socket_mode, 8) : 0o600;
    fs.chmodSync(controlSocket, mode);
    if (config.control.socket_group) {
      const gid = lookupGid(config.control.socket_group);
      if (gid !== null) fs.chownSync(controlSocket, process.getuid?.() ?? 0, gid);
    }
  } catch (err) {
    console.error(
      `[mcp-gateway] control socket jogosultság beállítása sikertelen: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  function reload(): { ok: true } | { ok: false; error: string } {
    try {
      const next = loadGatewayConfig(configPath);
      if (next.state_dir !== config.state_dir) {
        throw new Error('state_dir futás közben nem változtatható.');
      }
      if (next.listen.host !== config.listen.host || next.listen.port !== config.listen.port) {
        throw new Error('listen cím futás közben nem változtatható.');
      }
      if (next.control.socket_path !== config.control.socket_path) {
        throw new Error('control.socket_path futás közben nem változtatható.');
      }
      for (const node of next.nodes) leases.ensureNodeState(node.id);
      const nextAudit = new AuditLogger(next.audit_log);
      config = next;
      audit = nextAudit;
      upstreams.invalidateCache();
      recordAudit({
        event: 'config',
        decision: 'allow',
        result: 'reloaded',
      });
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[mcp-gateway] konfiguráció újratöltés elutasítva: ${msg}`);
      recordAudit({
        event: 'config',
        decision: 'deny',
        result: 'reload_rejected',
        reason: msg,
      });
      return { ok: false, error: msg };
    }
  }

  let closed = false;
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    clearInterval(sweeper);
    const closeHttp = (server: http.Server) =>
      new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
          server.closeAllConnections?.();
        } catch {
          resolve();
        }
      });
    await closeHttp(mcpServer);
    await closeHttp(controlServer);
    try {
      fs.unlinkSync(controlSocket);
    } catch {}
    try {
      db.close();
    } catch {}
  }

  return {
    get config() {
      return config;
    },
    port: config.listen.port,
    controlSocket,
    services: { db, leases, sessions, upstreams, idempotency, artifacts },
    reload,
    close,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let configPath = '/etc/forgebot/mcp-gateway.json';
  const idx = args.indexOf('--config');
  if (idx !== -1) {
    if (!args[idx + 1]) throw new Error('Használat: node dist/mcp-gateway/main.js --config <path>');
    configPath = args[idx + 1];
  }
  const handle = await startGateway(configPath);
  console.log(
    `[mcp-gateway v${GATEWAY_VER}] listening on http://${handle.config.listen.host}:${handle.port}${handle.config.listen.path} control=${handle.controlSocket}`
  );

  process.on('SIGHUP', () => {
    handle.reload();
  });
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[mcp-gateway] leállás (${signal})...`);
    await handle.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join('mcp-gateway', 'main.js'));
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
