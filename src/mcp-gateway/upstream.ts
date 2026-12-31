import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { GatewayConfig } from './types.js';

export interface UpstreamCallResult {
  content?: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly kind: 'unavailable' | 'timeout' | 'connection_lost' | 'protocol' | 'not_configured',
    readonly nodeId?: string
  ) {
    super(message);
  }
}

interface AdvertisedCacheEntry {
  expiresAt: number;
  tools: string[] | null;
}

function buildHeaders(
  config: GatewayConfig,
  nodeId: string,
  capability: string
): Record<string, string> {
  const node = config.nodes.find((n) => n.id === nodeId);
  const up = node?.upstreams?.[capability];
  if (!up) return {};
  const env = config.secrets.upstream_env[`${nodeId}:${capability}`] ?? {};
  const headers: Record<string, string> = {};
  if (up.auth?.token_env) {
    const token = env[up.auth.token_env];
    if (token) headers.Authorization = `Bearer ${token}`;
  } else if (up.auth?.header && up.auth.value_env) {
    const value = env[up.auth.value_env];
    if (value) headers[up.auth.header] = value;
  }
  return headers;
}

export class UpstreamManager {
  private readonly advertisedCache = new Map<string, AdvertisedCacheEntry>();
  private readonly cacheTtlMs: number;

  constructor(
    private readonly getConfig: () => GatewayConfig,
    opts?: { cacheTtlMs?: number }
  ) {
    this.cacheTtlMs = opts?.cacheTtlMs ?? 5000;
  }

  invalidateCache(): void {
    this.advertisedCache.clear();
  }

  private resolveUpstream(nodeId: string, capability: string) {
    const config = this.getConfig();
    const node = config.nodes.find((n) => n.id === nodeId);
    if (!node) {
      throw new UpstreamError(`Ismeretlen node: ${nodeId}`, 'not_configured', nodeId);
    }
    const up = node.upstreams?.[capability];
    if (!up) {
      throw new UpstreamError(
        `A node (${nodeId}) nem rendelkezik ${capability} upstream konfigurációval.`,
        'not_configured',
        nodeId
      );
    }
    return { config, up };
  }

  private async withClient<T>(
    nodeId: string,
    capability: string,
    fn: (client: Client) => Promise<T>,
    timeoutMs?: number
  ): Promise<T> {
    const { config, up } = this.resolveUpstream(nodeId, capability);
    const timeout = timeoutMs ?? (up.timeout_sec ?? config.request_timeout_sec ?? 30) * 1000;
    const headers = buildHeaders(config, nodeId, capability);
    const transport = new StreamableHTTPClientTransport(new URL(up.url), {
      requestInit: { headers },
      reconnectionOptions: {
        maxRetries: 0,
        initialReconnectionDelay: 1000,
        maxReconnectionDelay: 1000,
        reconnectionDelayGrowFactor: 1,
      },
    });
    const client = new Client(
      { name: 'forgebot-mcp-gateway', version: '0.1.0' },
      { capabilities: {} }
    );
    try {
      await client.connect(transport, { timeout });
      return await fn(client);
    } catch (err) {
      if (err instanceof UpstreamError) throw err;
      const e = err as { code?: number; name?: string; message?: string };
      const msg = e?.message ?? String(err);
      const isTimeout =
        /timed out|timeout|RequestTimeout/i.test(msg) || /timeout/i.test(e?.name ?? '');
      if (isTimeout) {
        throw new UpstreamError(`Upstream időtúllépés (${nodeId}/${capability})`, 'timeout', nodeId);
      }
      if (/ECONNREFUSED|ENOTFOUND|fetch failed|connect/i.test(msg)) {
        throw new UpstreamError(`Upstream nem elérhető (${nodeId}/${capability})`, 'unavailable', nodeId);
      }
      throw new UpstreamError(`Upstream hiba (${nodeId}/${capability}): ${msg}`, 'protocol', nodeId);
    } finally {
      try {
        await client.close();
      } catch {}
    }
  }

  async listAdvertisedTools(nodeId: string, capability: string, force = false): Promise<string[]> {
    const cacheKey = `${nodeId}:${capability}`;
    const now = Date.now();
    const cached = this.advertisedCache.get(cacheKey);
    if (!force && cached && cached.expiresAt > now) {
      return cached.tools ?? [];
    }
    try {
      const names = await this.withClient(nodeId, capability, async (client) => {
        const out: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
          const res = await client.listTools(cursor ? { cursor } : undefined);
          for (const t of res.tools ?? []) {
            if (typeof t.name === 'string') out.push(t.name);
          }
          cursor = res.nextCursor;
          if (!cursor) break;
        }
        return out;
      });
      this.advertisedCache.set(cacheKey, { expiresAt: now + this.cacheTtlMs, tools: names });
      return names;
    } catch {
      this.advertisedCache.set(cacheKey, { expiresAt: now + 1000, tools: null });
      return [];
    }
  }

  async callTool(
    nodeId: string,
    capability: string,
    toolName: string,
    args: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<UpstreamCallResult> {
    const config = this.getConfig();
    const node = config.nodes.find((n) => n.id === nodeId);
    const up = node?.upstreams?.[capability];
    const effectiveTimeout =
      timeoutMs ?? (up?.timeout_sec ?? config.request_timeout_sec ?? 30) * 1000;
    return this.withClient(
      nodeId,
      capability,
      async (client) => {
        const res = await client.callTool(
          { name: toolName, arguments: args },
          undefined,
          { timeout: effectiveTimeout }
        );
        return res as unknown as UpstreamCallResult;
      },
      effectiveTimeout
    );
  }
}
