import fs from 'node:fs';
import path from 'node:path';
import type {
  ArtifactConfig,
  GatewayConfig,
  NodeConfig,
  UpstreamConfig,
} from './types.js';
import { isJobMode, validatePermissionList } from './policy.js';

type JsonObject = Record<string, unknown>;

function fail(where: string, message: string): never {
  throw new Error(`${where}: ${message}`);
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectObject(value: unknown, where: string): JsonObject {
  if (!isObject(value)) fail(where, 'objektumnak kell lennie');
  return value;
}

function assertAllowedKeys(obj: JsonObject, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      fail(where, `ismeretlen/ismeretlen mező engedélyezve: ${key}`);
    }
  }
}

function expectString(value: unknown, where: string, opts?: { nonEmpty?: boolean }): string {
  if (typeof value !== 'string') fail(where, 'string típus szükséges');
  if (opts?.nonEmpty !== false && value.trim() === '') fail(where, 'nem lehet üres');
  if (value.includes('\0')) fail(where, 'NUL karakter tilos');
  return value;
}

function expectBool(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') fail(where, 'boolean típus szükséges');
  return value;
}

function expectInt(value: unknown, where: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) fail(where, 'egész szám szükséges');
  if (value < min || value > max) fail(where, `tartományon kívül (${min}..${max})`);
  return value;
}

function expectStringArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) fail(where, 'string tömb szükséges');
  return value.map((v, i) => expectString(v, `${where}[${i}]`));
}

function assertAbsolute(value: string, where: string): void {
  if (!path.posix.isAbsolute(value)) fail(where, 'abszolút útvonal szükséges');
}

export function parseEnvFile(filePath: string, where: string): Record<string, string> {
  assertAbsolute(filePath, where);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    fail(where, `env-fájl nem érhető el: ${filePath}`);
  }
  if (!st.isFile()) fail(where, `env-fájlnak szabályos fájlnak kell lennie: ${filePath}`);
  if ((st.mode & 0o077) !== 0) {
    fail(where, `env-fájl jogosultsága túl nyitott (0600 szükséges): ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const env: Record<string, string> = {};
  for (const [idx, line] of raw.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) fail(where, `érvénytelen env sor (${idx + 1})`);
    let val = m[2].trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    env[m[1]] = val;
  }
  return env;
}

function parseSecretFileRef(
  filePath: unknown,
  envName: unknown,
  where: string
): { filePath?: string; envName?: string } {
  let fp: string | undefined;
  let name: string | undefined;
  if (filePath !== undefined) {
    fp = expectString(filePath, `${where}.env_file`);
    assertAbsolute(fp, `${where}.env_file`);
  }
  if (envName !== undefined) {
    name = expectString(envName, `${where}.password_env`);
  }
  return { filePath: fp, envName: name };
}

function parseListen(value: unknown): GatewayConfig['listen'] {
  const obj = expectObject(value, 'listen');
  assertAllowedKeys(obj, ['host', 'port', 'path'], 'listen');
  const host = expectString(obj.host, 'listen.host');
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    fail('listen.host', 'csak loopback cím engedélyezett (127.0.0.1 / ::1 / localhost)');
  }
  const port = expectInt(obj.port, 'listen.port', 1, 65535);
  const p = expectString(obj.path ?? '/mcp', 'listen.path');
  if (!p.startsWith('/')) fail('listen.path', '/-rel kell kezdődnie');
  return { host, port, path: p };
}

function parseControl(value: unknown, secrets: GatewayConfig['secrets']): GatewayConfig['control'] {
  const obj = expectObject(value, 'control');
  assertAllowedKeys(
    obj,
    ['socket_path', 'socket_mode', 'socket_group', 'token_env_file', 'token_env', 'allowed_uids'],
    'control'
  );
  const socket_path = expectString(obj.socket_path, 'control.socket_path');
  assertAbsolute(socket_path, 'control.socket_path');
  let socket_mode: string | undefined;
  if (obj.socket_mode !== undefined) {
    socket_mode = expectString(obj.socket_mode, 'control.socket_mode');
    if (!/^0?[0-7]{3,4}$/.test(socket_mode)) fail('control.socket_mode', 'octális mód szükséges');
  }
  const socket_group =
    obj.socket_group !== undefined
      ? expectString(obj.socket_group, 'control.socket_group')
      : undefined;
  const token_env_file = expectString(obj.token_env_file, 'control.token_env_file');
  const token_env = expectString(obj.token_env, 'control.token_env');
  const env = parseEnvFile(token_env_file, 'control.token_env_file');
  const token = env[token_env];
  if (!token || token.length < 8) {
    fail('control.token_env_file', `hiányzó vagy túl rövid ${token_env} érték`);
  }
  let allowed_uids: number[] | undefined;
  if (obj.allowed_uids !== undefined) {
    if (!Array.isArray(obj.allowed_uids)) fail('control.allowed_uids', 'számtömb szükséges');
    allowed_uids = obj.allowed_uids.map((v, i) =>
      expectInt(v, `control.allowed_uids[${i}]`, 0, 2 ** 31 - 1)
    );
  }
  secrets.control_token = token;
  return { socket_path, socket_mode, socket_group, token_env_file, token_env, allowed_uids };
}

function parseUpstream(
  value: unknown,
  where: string,
  secrets: GatewayConfig['secrets'],
  envKey: string
): UpstreamConfig {
  const obj = expectObject(value, where);
  assertAllowedKeys(obj, ['url', 'env_file', 'auth', 'timeout_sec'], where);
  const url = expectString(obj.url, `${where}.url`);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    fail(`${where}.url`, 'érvénytelen URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail(`${where}.url`, 'csak http/https upstream engedélyezett');
  }
  let env: Record<string, string> = {};
  if (obj.env_file !== undefined) {
    const envFile = expectString(obj.env_file, `${where}.env_file`);
    env = parseEnvFile(envFile, `${where}.env_file`);
  }
  let auth: UpstreamConfig['auth'];
  if (obj.auth !== undefined) {
    const a = expectObject(obj.auth, `${where}.auth`);
    assertAllowedKeys(a, ['token_env', 'header', 'value_env'], `${where}.auth`);
    const hasBearer = a.token_env !== undefined;
    const hasHeader = a.header !== undefined || a.value_env !== undefined;
    if (hasBearer === hasHeader) {
      fail(`${where}.auth`, 'vagy token_env, vagy header+value_env szükséges');
    }
    if (hasBearer) {
      const tokenEnv = expectString(a.token_env, `${where}.auth.token_env`);
      if (!env[tokenEnv]) fail(`${where}.auth`, `hiányzó env változó: ${tokenEnv}`);
      auth = { token_env: tokenEnv };
    } else {
      if (a.header === undefined || a.value_env === undefined) {
        fail(`${where}.auth`, 'header és value_env együtt szükséges');
      }
      const header = expectString(a.header, `${where}.auth.header`);
      const valueEnv = expectString(a.value_env, `${where}.auth.value_env`);
      if (!env[valueEnv]) fail(`${where}.auth`, `hiányzó env változó: ${valueEnv}`);
      auth = { header, value_env: valueEnv };
    }
  }
  let timeout_sec: number | undefined;
  if (obj.timeout_sec !== undefined) {
    timeout_sec = expectInt(obj.timeout_sec, `${where}.timeout_sec`, 1, 600);
  }
  if (Object.keys(env).length > 0) {
    secrets.upstream_env[envKey] = env;
  }
  return { url, env_file: obj.env_file as string | undefined, auth, timeout_sec };
}

function parseArtifact(
  value: unknown,
  where: string,
  secrets: GatewayConfig['secrets'],
  nodeId: string
): ArtifactConfig {
  const obj = expectObject(value, where);
  assertAllowedKeys(
    obj,
    [
      'host',
      'port',
      'username',
      'password_env',
      'private_key_path',
      'passphrase_env',
      'env_file',
      'remote_root',
      'max_file_bytes',
      'quota_bytes',
      'host_key_check',
    ],
    where
  );
  const host = expectString(obj.host, `${where}.host`);
  const port = obj.port !== undefined ? expectInt(obj.port, `${where}.port`, 1, 65535) : 22;
  const username = expectString(obj.username, `${where}.username`);
  const remote_root = expectString(obj.remote_root, `${where}.remote_root`);
  assertAbsolute(remote_root, `${where}.remote_root`);
  if (remote_root.includes('/../') || remote_root.endsWith('/..')) {
    fail(`${where}.remote_root`, 'nem tartalmazhat .. szegmenst');
  }
  let env: Record<string, string> = {};
  if (obj.env_file !== undefined) {
    const envFile = expectString(obj.env_file, `${where}.env_file`);
    env = parseEnvFile(envFile, `${where}.env_file`);
  }
  const password_env =
    obj.password_env !== undefined
      ? expectString(obj.password_env, `${where}.password_env`)
      : undefined;
  const passphrase_env =
    obj.passphrase_env !== undefined
      ? expectString(obj.passphrase_env, `${where}.passphrase_env`)
      : undefined;
  const private_key_path =
    obj.private_key_path !== undefined
      ? expectString(obj.private_key_path, `${where}.private_key_path`)
      : undefined;
  if (private_key_path) {
    assertAbsolute(private_key_path, `${where}.private_key_path`);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(private_key_path);
    } catch {
      fail(`${where}.private_key_path`, 'privát kulcs nem érhető el');
    }
    if (!st.isFile()) fail(`${where}.private_key_path`, 'szabályos fájl szükséges');
    if ((st.mode & 0o077) !== 0) fail(`${where}.private_key_path`, '0600 jogosultság szükséges');
  }
  if (!password_env && !private_key_path) {
    fail(where, 'vagy password_env, vagy private_key_path szükséges');
  }
  if (password_env) {
    if (!obj.env_file) fail(`${where}.password_env`, 'env_file hivatkozás szükséges');
    if (!env[password_env]) fail(`${where}.password_env`, `hiányzó env változó: ${password_env}`);
  }
  if (passphrase_env) {
    if (!obj.env_file) fail(`${where}.passphrase_env`, 'env_file hivatkozás szükséges');
    if (!env[passphrase_env]) fail(`${where}.passphrase_env`, `hiányzó env változó: ${passphrase_env}`);
  }
  if (Object.keys(env).length > 0) {
    secrets.artifact_env[nodeId] = env;
  }
  const max_file_bytes =
    obj.max_file_bytes !== undefined
      ? expectInt(obj.max_file_bytes, `${where}.max_file_bytes`, 1, Number.MAX_SAFE_INTEGER)
      : undefined;
  const quota_bytes =
    obj.quota_bytes !== undefined
      ? expectInt(obj.quota_bytes, `${where}.quota_bytes`, 1, Number.MAX_SAFE_INTEGER)
      : undefined;
  const host_key_check =
    obj.host_key_check !== undefined ? expectBool(obj.host_key_check, `${where}.host_key_check`) : true;
  return {
    host,
    port,
    username,
    password_env,
    private_key_path,
    passphrase_env,
    env_file: obj.env_file as string | undefined,
    remote_root,
    max_file_bytes,
    quota_bytes,
    host_key_check,
  };
}

function parseNode(
  value: unknown,
  idx: number,
  secrets: GatewayConfig['secrets']
): NodeConfig {
  const where = `nodes[${idx}]`;
  const obj = expectObject(value, where);
  assertAllowedKeys(obj, ['id', 'capabilities', 'capacity', 'upstreams', 'artifact'], where);
  const id = expectString(obj.id, `${where}.id`);
  if (!/^[A-Za-z0-9_.-]+$/.test(id)) fail(`${where}.id`, 'csak [A-Za-z0-9_.-] karakterek engedélyezettek');
  const capabilities = expectStringArray(obj.capabilities, `${where}.capabilities`);
  if (new Set(capabilities).size !== capabilities.length) {
    fail(`${where}.capabilities`, 'duplikált képesség');
  }
  for (const cap of capabilities) {
    if (!['codewalker', 'blender', 'artifacts'].includes(cap)) {
      fail(`${where}.capabilities`, `ismeretlen képesség: ${cap}`);
    }
  }
  const capacity =
    obj.capacity !== undefined ? expectInt(obj.capacity, `${where}.capacity`, 1, 1000) : 1;
  let upstreams: Record<string, UpstreamConfig> | undefined;
  if (obj.upstreams !== undefined) {
    const upObj = expectObject(obj.upstreams, `${where}.upstreams`);
    upstreams = {};
    for (const [cap, val] of Object.entries(upObj)) {
      if (!capabilities.includes(cap)) {
        fail(`${where}.upstreams.${cap}`, 'a node nem rendelkezik ezzel a képességgel');
      }
      if (cap === 'artifacts') {
        fail(`${where}.upstreams.${cap}`, 'az artifacts képesség SFTP-n keresztül megy, nem upstream MCP-n');
      }
      upstreams[cap] = parseUpstream(val, `${where}.upstreams.${cap}`, secrets, `${id}:${cap}`);
    }
  }
  let artifact: ArtifactConfig | undefined;
  if (obj.artifact !== undefined) {
    if (!capabilities.includes('artifacts')) {
      fail(`${where}.artifact`, 'az artifacts konfigurációhoz artifacts képesség szükséges');
    }
    artifact = parseArtifact(obj.artifact, `${where}.artifact`, secrets, id);
  } else if (capabilities.includes('artifacts')) {
    fail(`${where}.artifact`, 'artifacts képességhez artifact blokk szükséges');
  }
  return { id, capabilities, capacity, upstreams, artifact };
}

function parsePermissions(value: unknown): GatewayConfig['permissions'] {
  if (value === undefined) return {};
  const obj = expectObject(value, 'permissions');
  assertAllowedKeys(obj, ['default', 'profiles'], 'permissions');

  const parseModeMap = (val: unknown, where: string): Partial<Record<'ask' | 'plan' | 'pr', string[]>> => {
    const m = expectObject(val, where);
    const out: Partial<Record<'ask' | 'plan' | 'pr', string[]>> = {};
    for (const [mode, list] of Object.entries(m)) {
      if (!isJobMode(mode)) fail(`${where}.${mode}`, 'ismeretlen mód');
      const ids = expectStringArray(list, `${where}.${mode}`);
      validatePermissionList(mode, ids, `${where}.${mode}`);
      out[mode] = ids;
    }
    return out;
  };

  const result: GatewayConfig['permissions'] = {};
  if (obj.default !== undefined) {
    result.default = parseModeMap(obj.default, 'permissions.default');
  }
  if (obj.profiles !== undefined) {
    const profiles = expectObject(obj.profiles, 'permissions.profiles');
    result.profiles = {};
    for (const [name, val] of Object.entries(profiles)) {
      if (!/^[A-Za-z0-9_.-]+$/.test(name)) fail('permissions.profiles', `érvénytelen profilnév: ${name}`);
      result.profiles[name] = parseModeMap(val, `permissions.profiles.${name}`);
    }
  }
  return result;
}

export function parseGatewayConfig(rawValue: unknown): GatewayConfig {
  const obj = expectObject(rawValue, 'config');
  assertAllowedKeys(
    obj,
    [
      'listen',
      'state_dir',
      'audit_log',
      'control',
      'token',
      'session',
      'nodes',
      'permissions',
      'artifacts',
      'request_timeout_sec',
    ],
    'config'
  );

  const secrets: GatewayConfig['secrets'] = {
    control_token: '',
    upstream_env: {},
    artifact_env: {},
  };

  const listen = parseListen(obj.listen);
  const state_dir = expectString(obj.state_dir, 'state_dir');
  assertAbsolute(state_dir, 'state_dir');
  const audit_log = expectString(obj.audit_log, 'audit_log');
  assertAbsolute(audit_log, 'audit_log');
  const control = parseControl(obj.control, secrets);

  const tokenObj =
    obj.token !== undefined ? expectObject(obj.token, 'token') : {};
  assertAllowedKeys(tokenObj, ['ttl_sec', 'max_lifetime_sec', 'sliding'], 'token');
  const ttl_sec =
    tokenObj.ttl_sec !== undefined ? expectInt(tokenObj.ttl_sec, 'token.ttl_sec', 1, 86400) : 120;
  const max_lifetime_sec =
    tokenObj.max_lifetime_sec !== undefined
      ? expectInt(tokenObj.max_lifetime_sec, 'token.max_lifetime_sec', 1, 7 * 86400)
      : 900;
  if (max_lifetime_sec < ttl_sec) fail('token.max_lifetime_sec', 'nem lehet rövidebb, mint ttl_sec');
  const sliding =
    tokenObj.sliding !== undefined ? expectBool(tokenObj.sliding, 'token.sliding') : true;

  const sessionObj =
    obj.session !== undefined ? expectObject(obj.session, 'session') : {};
  assertAllowedKeys(sessionObj, ['heartbeat_timeout_sec', 'max_session_sec'], 'session');
  const heartbeat_timeout_sec =
    sessionObj.heartbeat_timeout_sec !== undefined
      ? expectInt(sessionObj.heartbeat_timeout_sec, 'session.heartbeat_timeout_sec', 1, 3600)
      : 30;
  const max_session_sec =
    sessionObj.max_session_sec !== undefined
      ? expectInt(sessionObj.max_session_sec, 'session.max_session_sec', 1, 7 * 86400)
      : 3600;

  if (!Array.isArray(obj.nodes) || obj.nodes.length === 0) {
    fail('nodes', 'legalább egy node szükséges');
  }
  const nodes = obj.nodes.map((n, i) => parseNode(n, i, secrets));
  const seenIds = new Set<string>();
  for (const n of nodes) {
    if (seenIds.has(n.id)) fail('nodes', `duplikált node id: ${n.id}`);
    seenIds.add(n.id);
  }

  const permissions = parsePermissions(obj.permissions);

  let artifacts: GatewayConfig['artifacts'];
  if (obj.artifacts !== undefined) {
    const a = expectObject(obj.artifacts, 'artifacts');
    assertAllowedKeys(a, ['max_file_bytes', 'quota_bytes'], 'artifacts');
    artifacts = {
      max_file_bytes:
        a.max_file_bytes !== undefined
          ? expectInt(a.max_file_bytes, 'artifacts.max_file_bytes', 1, Number.MAX_SAFE_INTEGER)
          : undefined,
      quota_bytes:
        a.quota_bytes !== undefined
          ? expectInt(a.quota_bytes, 'artifacts.quota_bytes', 1, Number.MAX_SAFE_INTEGER)
          : undefined,
    };
  }

  let request_timeout_sec: number | undefined;
  if (obj.request_timeout_sec !== undefined) {
    request_timeout_sec = expectInt(obj.request_timeout_sec, 'request_timeout_sec', 1, 600);
  }

  return {
    listen,
    state_dir,
    audit_log,
    control,
    token: { ttl_sec, max_lifetime_sec, sliding },
    session: { heartbeat_timeout_sec, max_session_sec },
    nodes,
    permissions,
    artifacts,
    request_timeout_sec: request_timeout_sec ?? 30,
    secrets,
  };
}

export function loadGatewayConfig(configPath: string): GatewayConfig {
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch {
    throw new Error(`Gateway konfiguráció nem olvasható: ${configPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Gateway konfiguráció érvénytelen JSON: ${configPath}`);
  }
  return parseGatewayConfig(parsed);
}

function isSecretLikeKey(key: string): boolean {
  return /password|passwd|secret|token|api[_-]?key|private[_-]?key/i.test(key);
}

export function redactConfigForLog(config: GatewayConfig): Record<string, unknown> {
  return {
    listen: config.listen,
    state_dir: config.state_dir,
    audit_log: config.audit_log,
    node_ids: config.nodes.map((n) => n.id),
    permissions: config.permissions,
  };
}

// Re-exported to make accidental secret-like inline fields easier to detect in tests.
export { isSecretLikeKey };
