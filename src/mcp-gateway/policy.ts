import type { GatewayConfig, JobMode } from './types.js';

export type ToolKind = 'codewalker' | 'blender' | 'artifact';
export type ToolAccess = 'read' | 'write';

export interface CanonicalTool {
  id: string;
  description: string;
  kind: ToolKind;
  access: ToolAccess;
  /** Upstream MCP tool name (not used for gateway-native artifact tools). */
  upstreamTool?: string;
  /** Required node capability, if any. */
  capability?: 'codewalker' | 'blender';
  /** Canonical JSON schema shown to agents. */
  inputSchema: Record<string, unknown>;
}

const idempotencyProperty = {
  idempotency_key: {
    type: 'string',
    description: 'Kötelező, egyedi kulcs író művelethez. Ismétléskor a gateway nem hajtja végre újra az írást.',
    minLength: 1,
    maxLength: 200,
  },
};

export const CANONICAL_TOOLS: readonly CanonicalTool[] = Object.freeze([
  {
    id: 'codewalker.list_files',
    description: 'Fájlok listázása a munkakönyvtárban (csak olvasás).',
    kind: 'codewalker',
    access: 'read',
    capability: 'codewalker',
    upstreamTool: 'list_files',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relatív útvonal.' },
      },
      additionalProperties: false,
    },
  },
  {
    id: 'codewalker.search',
    description: 'Keresés a kódbázisban (csak olvasás).',
    kind: 'codewalker',
    access: 'read',
    capability: 'codewalker',
    upstreamTool: 'search',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        path: { type: 'string' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    id: 'codewalker.read_file',
    description: 'Fájl tartalmának olvasása (csak olvasás).',
    kind: 'codewalker',
    access: 'read',
    capability: 'codewalker',
    upstreamTool: 'read_file',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    id: 'codewalker.git_status',
    description: 'Git status lekérdezése (csak olvasás).',
    kind: 'codewalker',
    access: 'read',
    capability: 'codewalker',
    upstreamTool: 'git_status',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    id: 'codewalker.git_diff',
    description: 'Git diff lekérdezése (csak olvasás).',
    kind: 'codewalker',
    access: 'read',
    capability: 'codewalker',
    upstreamTool: 'git_diff',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    id: 'blender.get_state',
    description: 'Blender jelenlegi állapotának lekérdezése (csak olvasás).',
    kind: 'blender',
    access: 'read',
    capability: 'blender',
    upstreamTool: 'get_state',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    id: 'blender.render',
    description: 'Blender render indítása (író művelet, idempotencia-kulcs kötelező).',
    kind: 'blender',
    access: 'write',
    capability: 'blender',
    upstreamTool: 'render',
    inputSchema: {
      type: 'object',
      properties: {
        scene: { type: 'string' },
        output: { type: 'string' },
        ...idempotencyProperty,
      },
      additionalProperties: false,
    },
  },
  {
    id: 'blender.execute_script',
    description: 'Blender Python szkript futtatása (író művelet, idempotencia-kulcs kötelező).',
    kind: 'blender',
    access: 'write',
    capability: 'blender',
    upstreamTool: 'execute_script',
    inputSchema: {
      type: 'object',
      properties: {
        script: { type: 'string' },
        ...idempotencyProperty,
      },
      required: ['script'],
      additionalProperties: false,
    },
  },
  {
    id: 'artifacts.push',
    description: 'Fájl feltöltése a munkakönyvtárból az artifact-tárolóba (SFTP, író művelet).',
    kind: 'artifact',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relatív útvonal a workspace-en belül.' },
        artifact_path: { type: 'string', description: 'Relatív útvonal az artifact gyökérben.' },
        expected_sha256: { type: 'string' },
        expected_size: { type: 'number' },
        ...idempotencyProperty,
      },
      required: ['path', 'idempotency_key'],
      additionalProperties: false,
    },
  },
  {
    id: 'artifacts.pull',
    description: 'Fájl letöltése az artifact-tárolóból a munkakönyvtárba (SFTP, csak olvasás).',
    kind: 'artifact',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        artifact_path: { type: 'string', description: 'Relatív útvonal az artifact gyökérben.' },
        path: { type: 'string', description: 'Relatív útvonal a workspace-en belül.' },
        expected_sha256: { type: 'string' },
        expected_size: { type: 'number' },
      },
      required: ['artifact_path', 'path'],
      additionalProperties: false,
    },
  },
]);

export const TOOL_BY_ID: ReadonlyMap<string, CanonicalTool> = new Map(
  CANONICAL_TOOLS.map((t) => [t.id, t])
);

export const READ_ONLY_CODEWALKER_TOOL_IDS = CANONICAL_TOOLS.filter(
  (t) => t.kind === 'codewalker' && t.access === 'read'
).map((t) => t.id);

export const DEFAULT_PERMISSIONS: Record<JobMode, string[]> = {
  ask: [...READ_ONLY_CODEWALKER_TOOL_IDS],
  plan: [...READ_ONLY_CODEWALKER_TOOL_IDS],
  pr: [
    ...READ_ONLY_CODEWALKER_TOOL_IDS,
    'blender.get_state',
    'blender.render',
    'blender.execute_script',
    'artifacts.push',
    'artifacts.pull',
  ],
};

const MODES: readonly JobMode[] = ['ask', 'plan', 'pr'];

export function isJobMode(value: unknown): value is JobMode {
  return typeof value === 'string' && (MODES as readonly string[]).includes(value);
}

export function validatePermissionList(mode: JobMode, toolIds: string[], where: string): void {
  for (const id of toolIds) {
    const tool = TOOL_BY_ID.get(id);
    if (!tool) {
      throw new Error(`${where}: ismeretlen eszköz a permissions listában: ${id}`);
    }
    if (mode === 'ask' || mode === 'plan') {
      if (tool.kind !== 'codewalker' || tool.access !== 'read') {
        throw new Error(
          `${where}: ${mode} módban csak olvasó CodeWalker-eszköz engedélyezhető, de: ${id}`
        );
      }
    }
  }
  if (new Set(toolIds).size !== toolIds.length) {
    throw new Error(`${where}: duplikált eszköz a permissions listában`);
  }
}

export function resolvePermissionList(
  config: Pick<GatewayConfig, 'permissions'>,
  profile: string,
  mode: JobMode
): string[] {
  const profilePerms = config.permissions?.profiles?.[profile];
  const fromProfile = profilePerms?.[mode];
  if (fromProfile) return [...fromProfile];
  const fromDefault = config.permissions?.default?.[mode];
  if (fromDefault) return [...fromDefault];
  return [...DEFAULT_PERMISSIONS[mode]];
}

export function isToolAllowed(
  config: Pick<GatewayConfig, 'permissions'>,
  profile: string,
  mode: JobMode,
  toolId: string
): boolean {
  const tool = TOOL_BY_ID.get(toolId);
  if (!tool) return false;
  if ((mode === 'ask' || mode === 'plan') && (tool.kind !== 'codewalker' || tool.access !== 'read')) {
    return false;
  }
  return resolvePermissionList(config, profile, mode).includes(toolId);
}

export function allowedTools(
  config: Pick<GatewayConfig, 'permissions'>,
  profile: string,
  mode: JobMode
): CanonicalTool[] {
  return resolvePermissionList(config, profile, mode)
    .map((id) => TOOL_BY_ID.get(id))
    .filter((t): t is CanonicalTool => Boolean(t))
    .filter(
      (t) =>
        !((mode === 'ask' || mode === 'plan') && (t.kind !== 'codewalker' || t.access !== 'read'))
    );
}
