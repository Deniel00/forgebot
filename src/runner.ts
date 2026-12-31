import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { JobMode, OriHarness, ReasoningEffort, RunnerConfig, RunnerResult, StepItem, StepStatus } from './types.js';
import { scrubAgentEnv } from './mcp-integration.js';

export const VER = '0.4.3';

export type LivePhase =
  | 'starting'
  | 'thinking'
  | 'reading'
  | 'editing'
  | 'running'
  | 'done'
  | 'failed';

export type RunnerStatusUpdate = {
  phase: LivePhase;
  detail: string;
  rawLine?: string;
};

function normalizeOpenRouterModel(model: string): string {
  const cleaned = model.replace(/^(openrouter\/)+/i, '');
  if (cleaned === 'free' || cleaned === 'auto') {
    return `openrouter/${cleaned}`;
  }
  return cleaned;
}

export function detectPhaseFromLine(line: string): LivePhase | null {
  const s = line.toLowerCase();
  if (/thinking|reasoning|gondolkod|thought/.test(s)) return 'thinking';
  if (/reading|read file|inspect|search|grep|glob|cat /.test(s)) return 'reading';
  if (/writing|edit|patch|create file|update file|diff|write/.test(s)) return 'editing';
  if (/bash|exec|command|running|test|npm|php|composer|git /.test(s)) return 'running';
  return null;
}

function buildModePrefix(mode: JobMode): string {
  if (mode === 'ask') {
    return '[MODE: ASK - READ ONLY. Do not edit, create, or delete any files. Answer concisely.]\n\n';
  }
  if (mode === 'plan') {
    return '[MODE: PLAN - READ ONLY. Do not edit files. Provide a clear step-by-step plan.]\n\n';
  }
  return '';
}

function defaultReasoningEffort(mode: JobMode): ReasoningEffort {
  if (mode === 'ask') return 'low';
  if (mode === 'pr') return 'high';
  return 'medium';
}

function mapAgyEffort(effort: ReasoningEffort): 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' {
  if (effort === 'persistent') return 'max';
  if (effort === 'minimal') return 'low';
  return effort;
}

function isRateLimitError(text: string): boolean {
  return /rate limit exceeded|free-models-per-day|too many requests|\bhttp 429\b|\b429\b|quota exceeded/i.test(text);
}

function extractOriSessionId(text: string): string | undefined {
  const m = text.match(/\b(ses_[a-z0-9]{8,})\b/i);
  return m?.[1];
}

function parseMarkdownChecklist(text: string): StepItem[] {
  const items: StepItem[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/);
    if (m) {
      items.push({
        status: m[1].toLowerCase() === 'x' ? 'done' : 'pending',
        title: m[2].trim().slice(0, 80),
      });
    }
  }
  return items;
}

function mapTodoStatus(raw: unknown): StepStatus {
  const s = String(raw ?? '').toLowerCase();
  if (s === 'completed' || s === 'done') return 'done';
  if (s === 'in_progress' || s === 'running') return 'in_progress';
  if (s === 'failed' || s === 'error') return 'failed';
  return 'pending';
}

function phaseFromToolName(name: string): LivePhase {
  const n = name.toLowerCase();
  if (/read|grep|glob|find|search|view|list/.test(n)) return 'reading';
  if (/edit|write|patch|create|update|replace/.test(n)) return 'editing';
  if (/bash|exec|command|run|test|shell/.test(n)) return 'running';
  return 'thinking';
}

function buildOriCommand(opts: {
  mode: JobMode;
  harness: OriHarness;
  model: string;
  effort: ReasoningEffort;
  oriProfile?: string;
  cwd: string;
  sessionId?: string;
  fullPrompt: string;
  mcpConfigPath?: string;
}): { cmd: string; args: string[]; streamJson: boolean } {
  const cmd = '/usr/local/bin/ori';

  if (opts.harness === 'claude') {
    const args: string[] = ['claude', '--model', opts.model, '--reasoning-effort', opts.effort];
    if (opts.oriProfile) {
      args.push('--profile', opts.oriProfile);
    }
    args.push('--', '-p', opts.fullPrompt, '--output-format', 'stream-json', '--verbose');
    if (opts.mcpConfigPath) {
      args.push('--mcp-config', opts.mcpConfigPath, '--strict-mcp-config');
    }
    if (opts.mode !== 'pr') {
      args.push('--permission-mode', 'plan', '--disallowedTools', 'Edit,Write,Bash');
    } else {
      args.push('--dangerously-skip-permissions');
    }
    return { cmd, args, streamJson: true };
  }

  if (opts.harness === 'antigravity') {
    // ori antigravity rejects --reasoning-effort; agy accepts --effort after --
    const args: string[] = [
      'antigravity',
      '--model',
      opts.model,
      '--',
      '-p',
      opts.fullPrompt,
      '--output-format',
      'stream-json',
      '--effort',
      mapAgyEffort(opts.effort),
    ];
    if (opts.mode !== 'pr') {
      args.push('--mode', 'plan');
    } else {
      args.push('--mode', 'accept-edits', '--dangerously-skip-permissions');
    }
    return { cmd, args, streamJson: true };
  }

  // Default: ori-code
  const args: string[] = [
    'ori-code',
    '--model',
    opts.model,
    '--reasoning-effort',
    opts.effort,
    'exec',
    '--cwd',
    opts.cwd,
  ];
  if (opts.sessionId) {
    args.push('--session', opts.sessionId);
  }
  args.push(opts.fullPrompt);
  return { cmd, args, streamJson: false };
}

export interface RunAgentOptions {
  mode: JobMode;
  runner: RunnerConfig;
  prompt: string;
  cwd: string;
  homeDir: string;
  openRouterApiKey: string;
  logPath: string;
  sessionId?: string;
  isCancelled?: () => boolean;
  onLine?: (line: string) => void;
  onStatus?: (update: RunnerStatusUpdate) => void;
  onSteps?: (steps: StepItem[]) => void;
  mcpConfigPath?: string;
  scrubEnvKeys?: string[];
}

export async function runAgent(opts: RunAgentOptions): Promise<RunnerResult> {
  try {
    return await runAgentImpl(opts);
  } finally {
    if (opts.mcpConfigPath) {
      try {
        fs.unlinkSync(opts.mcpConfigPath);
      } catch {}
    }
  }
}

async function runAgentImpl(opts: RunAgentOptions): Promise<RunnerResult> {
  const logStream = fs.createWriteStream(opts.logPath, { flags: 'a' });
  const env: NodeJS.ProcessEnv = {
    ...scrubAgentEnv(process.env, opts.scrubEnvKeys),
    HOME: opts.homeDir,
    XDG_CONFIG_HOME: `${opts.homeDir}/.config`,
    XDG_DATA_HOME: `${opts.homeDir}/.local/share`,
    OPENROUTER_API_KEY: opts.openRouterApiKey,
    ORI_TELEMETRY: '0',
  };

  let currentPhase: LivePhase = 'starting';
  const emitStatus = (phase: LivePhase, detail: string, rawLine?: string) => {
    currentPhase = phase;
    opts.onStatus?.({ phase, detail, rawLine });
  };

  emitStatus('starting', `Indítás (${opts.runner.adapter} / ${opts.runner.model})...`);

  if (opts.runner.adapter === 'openrouter') {
    const model = normalizeOpenRouterModel(opts.runner.model);
    const timeoutMs = (opts.runner.timeout_sec ?? 180) * 1000;
    console.log(`[runner v${VER}] openrouter request mode=${opts.mode} model=${model} cwd=${opts.cwd}`);
    emitStatus('thinking', `OpenRouter kérés küldése (${model})...`);

    try {
      const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${opts.openRouterApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: `${buildModePrefix(opts.mode)}${opts.prompt}` }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      const raw = await res.text();
      logStream.write(raw + '\n');
      logStream.end();

      if (!res.ok) {
        console.error(`[runner v${VER}] openrouter http ${res.status}`);
        emitStatus('failed', `OpenRouter HTTP ${res.status}`);
        return {
          exitCode: 1,
          summary: `OpenRouter HTTP ${res.status}: ${raw.slice(0, 1200)}`,
          files: [],
          cancelled: false,
        };
      }

      const data = JSON.parse(raw) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = data.choices?.[0]?.message?.content?.trim() || '(üres válasz)';
      opts.onLine?.(content);
      emitStatus('done', content.slice(0, 350));
      console.log(`[runner v${VER}] openrouter ok chars=${content.length}`);

      return {
        exitCode: 0,
        summary: content,
        summaryShort: content.slice(0, 350),
        files: [],
        cancelled: false,
      };
    } catch (err) {
      logStream.end();
      const cancelled = Boolean(opts.isCancelled?.());
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[runner v${VER}] openrouter error:`, msg);
      emitStatus('failed', `OpenRouter hiba: ${msg}`);
      return {
        exitCode: 1,
        summary: `OpenRouter hiba: ${msg}`,
        files: [],
        cancelled,
      };
    }
  }

  const fullPrompt = `${buildModePrefix(opts.mode)}${opts.prompt}`;

  if (opts.runner.adapter === 'ori') {
    const harness: OriHarness = opts.runner.harness ?? 'ori-code';
    const effort: ReasoningEffort = opts.runner.reasoning_effort ?? defaultReasoningEffort(opts.mode);
    const modelsToTry = [opts.runner.model, ...(opts.runner.fallback_models ?? [])].filter(
      (m, i, arr) => Boolean(m) && arr.indexOf(m) === i
    );

    let lastResult: RunnerResult = { exitCode: 1, summary: 'Nincs futtatható modell.', files: [], cancelled: false };

    for (let idx = 0; idx < modelsToTry.length; idx++) {
      const model = modelsToTry[idx];
      if (idx > 0) {
        emitStatus('starting', `Rate limit miatt fallback modell indítása (${harness} / ${model})...`);
        logStream.write(`\n--- [forgebot fallback ${idx}/${modelsToTry.length - 1}] model=${model} ---\n`);
      }

      const { cmd, args, streamJson } = buildOriCommand({
        mode: opts.mode,
        harness,
        model,
        effort,
        oriProfile: opts.runner.ori_profile,
        cwd: opts.cwd,
        sessionId: idx === 0 ? opts.sessionId : undefined,
        fullPrompt,
        mcpConfigPath: opts.mcpConfigPath,
      });

      console.log(
        `[runner v${VER}] spawn mode=${opts.mode} adapter=ori harness=${harness} model=${model} effort=${effort} session=${idx === 0 && opts.sessionId ? opts.sessionId : 'new'} cwd=${opts.cwd}`
      );

      lastResult = await spawnCliProcess({
        cmd,
        args,
        cwd: opts.cwd,
        env,
        timeoutSec: opts.runner.timeout_sec ?? 300,
        logStream,
        streamJson,
        isCancelled: opts.isCancelled,
        onLine: opts.onLine,
        onStatus: emitStatus,
        onSteps: opts.onSteps,
        getCurrentPhase: () => currentPhase,
        closeLogOnFinish: false,
        agentUid: opts.runner.agent_uid,
        agentGid: opts.runner.agent_gid,
      });

      if (lastResult.exitCode === 0 || lastResult.cancelled) {
        break;
      }
      if (idx < modelsToTry.length - 1 && isRateLimitError(lastResult.summary)) {
        continue;
      }
      break;
    }

    logStream.end();
    return lastResult;
  }

  let cmd = 'opencode';
  let args: string[] = [];

  if (opts.runner.adapter === 'claude') {
    cmd = 'claude';
    args = ['-p', fullPrompt, '--model', opts.runner.model];
    if (opts.mcpConfigPath) {
      args.push('--mcp-config', opts.mcpConfigPath, '--strict-mcp-config');
    }
    if (opts.mode !== 'pr') {
      args.push('--disallowedTools', 'Edit,Write,Bash');
    }
  } else {
    cmd = 'opencode';
    args = ['run', '--model', `openrouter/${normalizeOpenRouterModel(opts.runner.model)}`, fullPrompt];
  }

  console.log(
    `[runner v${VER}] spawn mode=${opts.mode} adapter=${opts.runner.adapter} cmd=${cmd} model=${opts.runner.model} cwd=${opts.cwd}`
  );

  return spawnCliProcess({
    cmd,
    args,
    cwd: opts.cwd,
    env,
    timeoutSec: opts.runner.timeout_sec ?? 300,
    logStream,
    streamJson: false,
    isCancelled: opts.isCancelled,
    onLine: opts.onLine,
    onStatus: emitStatus,
    onSteps: opts.onSteps,
    getCurrentPhase: () => currentPhase,
    closeLogOnFinish: true,
    agentUid: opts.runner.agent_uid,
    agentGid: opts.runner.agent_gid,
  });
}

function spawnCliProcess(opts: {
  cmd: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutSec: number;
  logStream: fs.WriteStream;
  streamJson: boolean;
  isCancelled?: () => boolean;
  onLine?: (line: string) => void;
  onStatus: (phase: LivePhase, detail: string, rawLine?: string) => void;
  onSteps?: (steps: StepItem[]) => void;
  getCurrentPhase: () => LivePhase;
  closeLogOnFinish: boolean;
  agentUid?: number;
  agentGid?: number;
}): Promise<RunnerResult> {
  return new Promise<RunnerResult>((resolve) => {
    let settled = false;
    const finish = (result: RunnerResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      clearInterval(cancelPoll);
      if (opts.closeLogOnFinish) {
        opts.logStream.end();
      }
      resolve(result);
    };

    let spawnCmd = opts.cmd;
    let spawnArgs = opts.args;
    if (opts.agentUid !== undefined || opts.agentGid !== undefined) {
      const setpriv = fs.existsSync('/usr/bin/setpriv')
        ? '/usr/bin/setpriv'
        : fs.existsSync('/bin/setpriv')
        ? '/bin/setpriv'
        : null;
      if (!setpriv) {
        const summary = 'Agent izoláció nem alkalmazható: a setpriv program nem található.';
        opts.onStatus('failed', summary);
        finish({ exitCode: 1, summary, files: [], cancelled: false });
        return;
      }
      const isoArgs: string[] = ['--clear-groups'];
      if (opts.agentGid !== undefined) isoArgs.push('--regid', String(opts.agentGid));
      if (opts.agentUid !== undefined) isoArgs.push('--reuid', String(opts.agentUid));
      isoArgs.push('--', opts.cmd, ...opts.args);
      spawnCmd = setpriv;
      spawnArgs = isoArgs;
    }

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let cancelled = false;
    let timedOut = false;

    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {}
    };

    const timeoutMs = opts.timeoutSec * 1000;
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      console.warn(`[runner v${VER}] timeout after ${opts.timeoutSec}s pid=${child.pid}`);
      opts.onStatus('failed', `Időtúllépés (${opts.timeoutSec}s)`);
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 3000);
    }, timeoutMs);

    const cancelPoll = setInterval(() => {
      if (opts.isCancelled?.() && !cancelled) {
        cancelled = true;
        console.warn(`[runner v${VER}] cancelled pid=${child.pid}`);
        opts.onStatus('failed', 'Megszakítva');
        killGroup('SIGTERM');
        setTimeout(() => killGroup('SIGKILL'), 3000);
      }
    }, 1500);

    let stdoutTail = '';
    let stdoutFull = '';
    let cleanTextTail = '';
    let cleanTextFull = '';
    let finalResultText = '';
    let lineBuf = '';
    let sessionId: string | undefined;
    let hasExplicitTodos = false;
    let toolSteps: StepItem[] = [];

    const pushToolStep = (label: string) => {
      if (hasExplicitTodos) return;
      const updated = toolSteps.map((s) => (s.status === 'in_progress' ? { ...s, status: 'done' as const } : s));
      const cleanLabel = label.slice(0, 75);
      if (updated[updated.length - 1]?.title !== cleanLabel) {
        updated.push({ title: cleanLabel, status: 'in_progress' });
      }
      toolSteps = updated.slice(-6);
      opts.onSteps?.(toolSteps);
    };

    const handleStreamJsonLine = (trimmed: string): boolean => {
      if (!trimmed.startsWith('{')) return false;
      try {
        const obj = JSON.parse(trimmed) as Record<string, unknown>;
        const sid = typeof obj.session_id === 'string' ? obj.session_id : undefined;
        if (sid && !sessionId) sessionId = sid;

        if (obj.type === 'result' && typeof obj.result === 'string') {
          finalResultText = obj.result;
          const mdSteps = parseMarkdownChecklist(finalResultText);
          if (!hasExplicitTodos && mdSteps.length > 0) {
            opts.onSteps?.(mdSteps);
          }
          return true;
        }

        const msg = obj.message as { content?: Array<Record<string, unknown>> } | undefined;
        if (obj.type === 'assistant' && Array.isArray(msg?.content)) {
          for (const block of msg.content) {
            if (block.type === 'text' && typeof block.text === 'string') {
              cleanTextFull = cleanTextFull ? `${cleanTextFull}\n${block.text}` : block.text;
              cleanTextTail = (cleanTextTail + '\n' + block.text).slice(-4000);
              const lastLine = block.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
              if (lastLine) {
                opts.onLine?.(lastLine);
                opts.onStatus('thinking', lastLine, lastLine);
              }
              const mdSteps = parseMarkdownChecklist(cleanTextTail);
              if (!hasExplicitTodos && mdSteps.length > 0) {
                opts.onSteps?.(mdSteps);
              }
            } else if (block.type === 'tool_use' && typeof block.name === 'string') {
              const input = (block.input ?? {}) as Record<string, unknown>;
              const rawTodos = Array.isArray(input.todos)
                ? input.todos
                : Array.isArray(input.steps)
                ? input.steps
                : null;
              if (rawTodos && /todo|step/i.test(block.name)) {
                hasExplicitTodos = true;
                const mapped: StepItem[] = rawTodos
                  .map((t) => {
                    const item = t as Record<string, unknown>;
                    const title = String(item.content ?? item.title ?? item.description ?? '').trim();
                    if (!title) return null;
                    return { title: title.slice(0, 80), status: mapTodoStatus(item.status) };
                  })
                  .filter((x): x is StepItem => x !== null);
                if (mapped.length > 0) {
                  toolSteps = mapped;
                  opts.onSteps?.(mapped);
                }
              } else {
                const target =
                  typeof input.file_path === 'string'
                    ? input.file_path
                    : typeof input.path === 'string'
                    ? input.path
                    : typeof input.command === 'string'
                    ? input.command
                    : '';
                const label = target ? `${block.name}: ${target}` : block.name;
                const phase = phaseFromToolName(block.name);
                pushToolStep(label);
                opts.onLine?.(label);
                opts.onStatus(phase, label, label);
              }
            }
          }
          return true;
        }

        const genericText =
          typeof obj.text === 'string'
            ? obj.text
            : typeof obj.content === 'string'
            ? obj.content
            : typeof obj.error === 'string'
            ? obj.error
            : null;
        if (genericText) {
          cleanTextFull = cleanTextFull ? `${cleanTextFull}\n${genericText}` : genericText;
          cleanTextTail = (cleanTextTail + '\n' + genericText).slice(-4000);
          const trimmedText = genericText.trim();
          if (trimmedText) {
            opts.onLine?.(trimmedText);
            opts.onStatus(detectPhaseFromLine(trimmedText) ?? opts.getCurrentPhase(), trimmedText, trimmedText);
          }
          return true;
        }
        return true;
      } catch {
        return false;
      }
    };

    const onChunk = (buf: Buffer) => {
      const text = buf.toString('utf8');
      opts.logStream.write(text);
      stdoutFull += text;
      stdoutTail = (stdoutTail + text).slice(-4000);
      if (!sessionId) {
        sessionId = extractOriSessionId(text);
      }

      lineBuf += text;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        if (opts.streamJson && handleStreamJsonLine(trimmed)) {
          continue;
        }
        opts.onLine?.(trimmed);
        const detected = detectPhaseFromLine(trimmed) ?? opts.getCurrentPhase();
        opts.onStatus(detected, trimmed, trimmed);

        if (!hasExplicitTodos) {
          const mdSteps = parseMarkdownChecklist(stdoutTail);
          if (mdSteps.length > 0) {
            toolSteps = mdSteps;
            opts.onSteps?.(mdSteps);
          }
        }
      }
    };

    child.stdout?.on('data', onChunk);
    child.stderr?.on('data', onChunk);

    child.on('error', (err) => {
      console.error(`[runner v${VER}] spawn error cmd=${opts.cmd}:`, err);
      opts.onStatus('failed', `Spawn hiba (${opts.cmd}): ${err.message}`);
      finish({
        exitCode: 1,
        summary: `Spawn hiba (${opts.cmd}): ${err.message}`,
        files: [],
        cancelled,
        sessionId,
      });
    });

    child.on('close', (code, signal) => {
      if (lineBuf.trim()) {
        if (!opts.streamJson || !handleStreamJsonLine(lineBuf.trim())) {
          opts.onLine?.(lineBuf.trim());
        }
      }
      const exitCode = code ?? 1;
      if (!hasExplicitTodos && toolSteps.length > 0) {
        toolSteps = toolSteps.map((s) =>
          s.status === 'in_progress' ? { ...s, status: exitCode === 0 && !cancelled && !timedOut ? 'done' : 'failed' } : s
        );
        opts.onSteps?.(toolSteps);
      }
      const rawSummary = (finalResultText || cleanTextFull || stdoutFull).trim();
      const summary = rawSummary || `exit ${exitCode}`;
      const summaryShort = summary.slice(0, 350);
      console.log(
        `[runner v${VER}] exit code=${exitCode} signal=${signal ?? 'none'} timedOut=${timedOut} cancelled=${cancelled}${sessionId ? ` session=${sessionId}` : ''}`
      );
      opts.onStatus(exitCode === 0 && !cancelled && !timedOut ? 'done' : 'failed', summaryShort);
      finish({
        exitCode,
        summary,
        summaryShort,
        files: [],
        cancelled,
        sessionId,
      });
    });
  });
}