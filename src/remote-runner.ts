import { execFileSync } from 'node:child_process';
import type { ExecutionConfig, FileStat, JobMode, RunnerConfig, RunnerResult, StepItem } from './types.js';

interface RemoteJobStatus {
  state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  phase?: string;
  detail?: string;
  steps?: StepItem[];
  sessionId?: string;
  exitCode?: number;
  summary?: string;
  files?: FileStat[];
  patch?: string;
  error?: string;
}

export interface RemoteExecutionOpts {
  jobId: string;
  profile: string;
  mode: JobMode;
  runner: RunnerConfig;
  execution: ExecutionConfig;
  repoUrl: string;
  baseBranch: string;
  prompt: string;
  sessionId?: string;
  isCancelled?: () => boolean;
  onStatus?: (phase: string, detail: string) => void;
  onSteps?: (steps: StepItem[]) => void;
}

function buildRemotePayload(opts: RemoteExecutionOpts) {
  return {
    job_id: opts.jobId,
    profile: opts.profile,
    mode: opts.mode,
    adapter: opts.runner.adapter,
    harness: opts.runner.harness ?? 'ori-code',
    model: opts.runner.model,
    reasoning_effort: opts.runner.reasoning_effort,
    fallback_models: opts.runner.fallback_models,
    ori_profile: opts.runner.ori_profile,
    session_id: opts.sessionId,
    timeout_sec: opts.runner.timeout_sec,
    repo_url: opts.repoUrl,
    base_branch: opts.baseBranch,
    workspace_mode: opts.execution.workspace_mode ?? 'worktree',
    workspace_dir: opts.execution.workspace_dir,
    dirty_policy: opts.execution.dirty_policy ?? 'abort',
    rollback_on_fail: opts.execution.rollback_on_fail ?? true,
    commit_and_pr: opts.execution.commit_and_pr,
    prompt: opts.prompt,
  };
}

async function runViaApi(opts: RemoteExecutionOpts): Promise<RunnerResult> {
  const apiUrl = opts.execution.api_url;
  const token = opts.execution.token_env ? process.env[opts.execution.token_env] : undefined;
  if (!apiUrl || !token) {
    throw new Error('Hiányzó remote-api URL vagy Bearer token.');
  }

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': opts.jobId,
  };

  const submitRes = await fetch(`${apiUrl.replace(/\/$/, '')}/v1/jobs`, {
    method: 'POST',
    headers,
    body: JSON.stringify(buildRemotePayload(opts)),
  });

  if (!submitRes.ok) {
    throw new Error(`Remote API submit hiba: HTTP ${submitRes.status}`);
  }

  const deadline = Date.now() + opts.runner.timeout_sec * 1000;
  let cancelSent = false;

  while (Date.now() < deadline) {
    if (opts.isCancelled?.() && !cancelSent) {
      cancelSent = true;
      await fetch(`${apiUrl.replace(/\/$/, '')}/v1/jobs/${encodeURIComponent(opts.jobId)}/cancel`, {
        method: 'POST',
        headers,
      }).catch(() => {});
    }

    const statusRes = await fetch(`${apiUrl.replace(/\/$/, '')}/v1/jobs/${encodeURIComponent(opts.jobId)}`, {
      headers,
    });
    if (!statusRes.ok) {
      throw new Error(`Remote API poll hiba: HTTP ${statusRes.status}`);
    }

    const data = (await statusRes.json()) as RemoteJobStatus;
    if (data.phase || data.detail) {
      opts.onStatus?.(data.phase ?? 'remote_running', data.detail ?? 'Remote futtatás folyamatban...');
    }
    if (Array.isArray(data.steps) && data.steps.length > 0) {
      opts.onSteps?.(data.steps);
    }

    if (data.state === 'completed' || data.state === 'failed' || data.state === 'cancelled') {
      let patch = data.patch;
      if (!patch && data.state === 'completed') {
        const patchRes = await fetch(`${apiUrl.replace(/\/$/, '')}/v1/jobs/${encodeURIComponent(opts.jobId)}/patch`, {
          headers,
        }).catch(() => null);
        if (patchRes?.ok) {
          patch = await patchRes.text();
        }
      }
      return {
        exitCode: data.exitCode ?? (data.state === 'completed' ? 0 : 1),
        summary: data.summary ?? data.error ?? 'Remote job befejeződött.',
        files: data.files ?? [],
        patch,
        cancelled: data.state === 'cancelled',
        sessionId: data.sessionId,
      };
    }

    await new Promise((r) => setTimeout(r, 2500));
  }

  throw new Error('Remote API job túllépte a timeoutot.');
}

function runViaSshFallback(opts: RemoteExecutionOpts): RunnerResult {
  const host = opts.execution.ssh_host;
  const user = opts.execution.ssh_user ?? 'forgebot';
  if (!host) {
    throw new Error('SSH fallback konfigurálva, de hiányzik execution.ssh_host.');
  }

  const payload = Buffer.from(JSON.stringify(buildRemotePayload(opts)), 'utf8').toString('base64');

  const sshArgs: string[] = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new'];
  if (opts.execution.ssh_key_path) {
    sshArgs.push('-i', opts.execution.ssh_key_path);
  }
  sshArgs.push(`${user}@${host}`, `run-job ${payload}`);

  const raw = execFileSync('ssh', sshArgs, {
    encoding: 'utf8',
    timeout: opts.runner.timeout_sec * 1000,
    maxBuffer: 16 * 1024 * 1024,
  });

  const parsed = JSON.parse(raw.trim()) as RemoteJobStatus;
  if (Array.isArray(parsed.steps) && parsed.steps.length > 0) {
    opts.onSteps?.(parsed.steps);
  }
  return {
    exitCode: parsed.exitCode ?? (parsed.state === 'failed' ? 1 : 0),
    summary: parsed.summary ?? parsed.error ?? 'SSH fallback futás kész.',
    files: parsed.files ?? [],
    patch: parsed.patch,
    cancelled: parsed.state === 'cancelled',
    sessionId: parsed.sessionId,
  };
}

export async function runRemoteExecution(opts: RemoteExecutionOpts): Promise<RunnerResult> {
  try {
    return await runViaApi(opts);
  } catch (apiErr) {
    if (opts.execution.fallback === 'ssh') {
      opts.onStatus?.('remote_running', 'Remote API nem elérhető, SSH fallback indítása...');
      return runViaSshFallback(opts);
    }
    throw apiErr;
  }
}
