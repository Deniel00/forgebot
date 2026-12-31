export type JobMode = 'ask' | 'plan' | 'pr';

export type JobStatus =
  | 'queued'
  | 'waiting_lock'
  | 'running'
  | 'pr_opened'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type OriHarness = 'ori-code' | 'claude' | 'antigravity';

export type ReasoningEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'
  | 'persistent';

export interface RunnerConfig {
  adapter: 'opencode' | 'claude' | 'openrouter' | 'ori';
  harness?: OriHarness;
  model: string;
  timeout_sec: number;
  reasoning_effort?: ReasoningEffort;
  fallback_models?: string[];
  ori_profile?: string;
  /** Optional restricted identity for the agent process (setpriv). */
  agent_uid?: number;
  agent_gid?: number;
}

export interface ExecutionConfig {
  mode: 'local' | 'remote-api';
  fallback?: 'ssh' | 'none';
  lock_key?: string;
  workspace_mode?: 'worktree' | 'live';
  workspace_dir?: string;
  dirty_policy?: 'abort' | 'allow';
  rollback_on_fail?: boolean;
  commit_and_pr?: boolean;
  api_url?: string;
  token_env?: string;
  ssh_host?: string;
  ssh_user?: string;
  ssh_key_path?: string;
  shared_mount_dir?: string;
}

export interface TestbedConfig {
  enabled: boolean;
  attach_mode: 'none' | 'mount' | 'ssh-tunnel' | 'compose';
  mount_or_endpoint?: string;
  env_file?: string;
  pre_hook?: string;
  post_hook?: string;
}

export interface McpProfileConfig {
  enabled?: boolean;
  required?: boolean;
  control_socket?: string;
  server_url?: string;
  control_token_env?: string;
  heartbeat_interval_sec?: number;
  deadline_margin_sec?: number;
}

export interface ProfileConfig {
  discord: {
    guild_id: string;
    channel_ids: string[];
    ask_roles?: string[];
    pr_roles?: string[];
    cooldown_sec?: number;
    daily_pr_limit?: number;
  };
  git: {
    repo_url: string;
    base_branch: string;
    branch_prefix: string;
    draft_pr: boolean;
    gh_token_env: string;
    ssh_key_path?: string;
    author_name?: string;
    author_email?: string;
  };
  execution?: ExecutionConfig;
  runners: Record<JobMode, RunnerConfig>;
  env: {
    openrouter_key_env: string;
    home_dir: string;
  };
  checks?: {
    enabled: boolean;
    commands: string[];
  };
  testbed?: TestbedConfig;
  mcp?: McpProfileConfig;
}

export interface BotConfig {
  data_dir: string;
  heavy_lock_file: string;
  profiles: Record<string, ProfileConfig>;
}

export interface FileStat {
  file_path: string;
  additions: number;
  deletions: number;
}

export type StepStatus = 'pending' | 'in_progress' | 'done' | 'failed';

export interface StepItem {
  title: string;
  status: StepStatus;
}

export interface RunnerResult {
  exitCode: number;
  summary: string;
  summaryShort?: string;
  planSummary?: string;
  files: FileStat[];
  patch?: string;
  cancelled?: boolean;
  sessionId?: string;
}