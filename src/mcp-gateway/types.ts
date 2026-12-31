export type JobMode = 'ask' | 'plan' | 'pr';

export interface GatewayListenConfig {
  host: string;
  port: number;
  path: string;
}

export interface GatewayControlConfig {
  socket_path: string;
  socket_mode?: string;
  socket_group?: string;
  token_env_file: string;
  token_env: string;
  allowed_uids?: number[];
}

export interface GatewayTokenConfig {
  ttl_sec: number;
  max_lifetime_sec: number;
  sliding: boolean;
}

export interface GatewaySessionConfig {
  heartbeat_timeout_sec: number;
  max_session_sec: number;
}

export interface UpstreamAuthConfig {
  token_env?: string;
  header?: string;
  value_env?: string;
}

export interface UpstreamConfig {
  url: string;
  env_file?: string;
  auth?: UpstreamAuthConfig;
  timeout_sec?: number;
}

export interface ArtifactConfig {
  host: string;
  port?: number;
  username: string;
  password_env?: string;
  private_key_path?: string;
  passphrase_env?: string;
  env_file?: string;
  remote_root: string;
  max_file_bytes?: number;
  quota_bytes?: number;
  host_key_check?: boolean;
}

export interface NodeConfig {
  id: string;
  capabilities: string[];
  capacity?: number;
  upstreams?: Record<string, UpstreamConfig>;
  artifact?: ArtifactConfig;
}

export interface PermissionsConfig {
  default?: Partial<Record<JobMode, string[]>>;
  profiles?: Record<string, Partial<Record<JobMode, string[]>>>;
}

export interface GatewayConfig {
  listen: GatewayListenConfig;
  state_dir: string;
  audit_log: string;
  control: GatewayControlConfig;
  token: GatewayTokenConfig;
  session: GatewaySessionConfig;
  nodes: NodeConfig[];
  permissions: PermissionsConfig;
  artifacts?: {
    max_file_bytes?: number;
    quota_bytes?: number;
  };
  request_timeout_sec?: number;
  /** Resolved secrets loaded from referenced 0600 env files. Never serialized. */
  secrets: {
    control_token: string;
    upstream_env: Record<string, Record<string, string>>;
    artifact_env: Record<string, Record<string, string>>;
  };
}

export interface SessionRecord {
  id: string;
  job_id: string;
  profile: string;
  mode: JobMode;
  workspace_dir: string;
  created_at: number;
  deadline_at: number;
  lease_expires_at: number;
  closed_at: number | null;
  status: string;
  node_id: string | null;
  node_fencing: number | null;
}

export interface TokenAuthContext {
  token_hash: string;
  session: SessionRecord;
}

export interface LeaseRecord {
  id: number;
  node_id: string;
  slot: number;
  session_id: string;
  job_id: string;
  fencing: number;
  state: string;
  acquired_at: number;
  expires_at: number;
}
