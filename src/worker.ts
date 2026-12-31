import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { BotConfig, FileStat, JobMode, StepItem, StepStatus } from './types.js';
import { appendEvent, openDb, upsertHeartbeat } from './db.js';
import { DiscordRestNotifier } from './discord-notifier.js';
import { resolveGitIdentity } from './git-identity.js';
import { resolveLockPath, withHeavyLock } from './lock.js';
import { prepareMcpSession } from './mcp-integration.js';
import { runRemoteExecution } from './remote-runner.js';
import { runAgent } from './runner.js';

export const WORKER_VER = '0.4.3';

function parseNumstat(raw: string): FileStat[] {
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => {
      const [add, del, filePath] = line.split(/\s+/, 3);
      return {
        file_path: filePath ?? '',
        additions: Number.isFinite(Number(add)) ? Number(add) : 0,
        deletions: Number.isFinite(Number(del)) ? Number(del) : 0,
      };
    })
    .filter((f) => f.file_path);
}

function hasForbiddenChanges(cwd: string): boolean {
  const status = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' });
  return status.split(/\r?\n/).some((line) => /(^|\s)(\.env|.*\.pem|.*\.key|id_rsa|id_ed25519)/.test(line));
}

function hasStagedChanges(cwd: string): boolean {
  try {
    execFileSync('git', ['diff', '--cached', '--quiet'], { cwd, stdio: 'pipe' });
    return false;
  } catch (err) {
    if ((err as { status?: number }).status === 1) return true;
    throw err;
  }
}

function runCommand(file: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }): string {
  try {
    return execFileSync(file, args, {
      cwd: opts.cwd,
      env: opts.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    const e = err as { stderr?: unknown; stdout?: unknown; message?: string };
    const stderr = typeof e.stderr === 'string' ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString('utf8') : '';
    const stdout = typeof e.stdout === 'string' ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString('utf8') : '';
    const detail = (stderr || stdout || e.message || 'ismeretlen hiba').trim().slice(0, 400);
    throw new Error(`${file} parancs sikertelen (${opts.cwd}): ${detail}`);
  }
}

function hasColumn(db: ReturnType<typeof openDb>, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

function prepareWorktree(
  mirrorDir: string,
  runDir: string,
  repoUrl: string,
  baseBranch: string,
  gitEnv: NodeJS.ProcessEnv
): () => void {
  fs.mkdirSync(path.dirname(mirrorDir), { recursive: true });
  if (!fs.existsSync(mirrorDir)) {
    execFileSync('git', ['clone', '--mirror', repoUrl, mirrorDir], { env: gitEnv, stdio: 'pipe' });
  } else {
    execFileSync('git', ['--git-dir', mirrorDir, 'fetch', '--prune', 'origin'], { env: gitEnv, stdio: 'pipe' });
  }
  execFileSync('git', ['--git-dir', mirrorDir, 'worktree', 'add', '--detach', runDir, `origin/${baseBranch}`], {
    env: gitEnv,
    stdio: 'pipe',
  });
  return () => {
    try {
      execFileSync('git', ['--git-dir', mirrorDir, 'worktree', 'remove', '--force', runDir], {
        env: gitEnv,
        stdio: 'pipe',
      });
    } catch {
      fs.rmSync(runDir, { recursive: true, force: true });
    }
  };
}

type LiveSnapshot = {
  wasClean: boolean;
  stashSha?: string;
};

function createLiveSnapshot(cwd: string, preDirty: string): LiveSnapshot {
  if (!preDirty) {
    return { wasClean: true };
  }
  try {
    const stashSha = execFileSync('git', ['stash', 'create', '--include-untracked'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return { wasClean: false, stashSha: stashSha || undefined };
  } catch {
    return { wasClean: false };
  }
}

function restoreLiveSnapshot(cwd: string, snap: LiveSnapshot): boolean {
  try {
    if (snap.wasClean) {
      execFileSync('git', ['checkout', '--', '.'], { cwd, stdio: 'pipe' });
      execFileSync('git', ['clean', '-fd'], { cwd, stdio: 'pipe' });
      return true;
    }
    if (snap.stashSha) {
      execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd, stdio: 'pipe' });
      execFileSync('git', ['clean', '-fd'], { cwd, stdio: 'pipe' });
      execFileSync('git', ['stash', 'apply', snap.stashSha], { cwd, stdio: 'pipe' });
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function findExistingPrUrl(cwd: string, branchName: string, env: NodeJS.ProcessEnv): string | null {
  try {
    const out = execFileSync('gh', ['pr', 'view', branchName, '--json', 'url', '-q', '.url'], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export async function main(): Promise<void> {
  process.umask(0o002);
  const args = process.argv.slice(2);
  const cfgIdx = args.indexOf('--config');
  const profIdx = args.indexOf('--profile');
  if (cfgIdx === -1 || profIdx === -1) {
    throw new Error('Használat: node dist/worker.js --config <path> --profile <name>');
  }

  const config = JSON.parse(fs.readFileSync(args[cfgIdx + 1], 'utf8')) as BotConfig;
  const profileName = args[profIdx + 1];
  const profile = config.profiles[profileName];
  if (!profile) throw new Error(`Ismeretlen profil: ${profileName}`);

  const workerId = `worker:${profileName}`;
  const db = openDb(path.join(config.data_dir, 'forgebot.sqlite'), path.join(process.cwd(), 'schema.sql'));
  const supportsContextBranch = hasColumn(db, 'jobs', 'context_branch');
  const supportsOriSession = hasColumn(db, 'jobs', 'ori_session_id');

  fs.mkdirSync(profile.env.home_dir, { recursive: true });
  fs.mkdirSync(path.join(config.data_dir, 'runs'), { recursive: true });
  fs.mkdirSync(path.join(config.data_dir, 'mirrors'), { recursive: true });

  const now = Math.floor(Date.now() / 1000);
  db.prepare(`
    UPDATE jobs SET status = 'queued', worker_id = NULL, lease_expires_at = NULL
    WHERE profile = ? AND status IN ('running', 'waiting_lock') AND (lease_expires_at IS NULL OR lease_expires_at < ?)
  `).run(profileName, now);

  upsertHeartbeat(db, workerId, profileName, 'idle', null);
  console.log(`[worker v${WORKER_VER}] started profile=${profileName} contextBranch=${supportsContextBranch}`);

  setInterval(() => {
    const active = db.prepare(
      "SELECT id, status FROM jobs WHERE profile = ? AND status IN ('running', 'waiting_lock') LIMIT 1"
    ).get(profileName) as { id: string; status: 'running' | 'waiting_lock' } | undefined;
    upsertHeartbeat(db, workerId, profileName, active ? active.status : 'idle', active?.id ?? null);
  }, 5000);

  while (true) {
    const selectCols = [
      'id',
      'mode',
      'prompt',
      'thread_id',
      'status_message_id',
      supportsContextBranch ? 'context_branch' : 'NULL AS context_branch',
      supportsOriSession ? 'ori_session_id' : 'NULL AS ori_session_id',
    ].join(', ');

    const job = db.prepare(`
      SELECT ${selectCols} FROM jobs
      WHERE profile = ? AND status = 'queued'
      ORDER BY created_at ASC LIMIT 1
    `).get(profileName) as {
      id: string;
      mode: JobMode;
      prompt: string;
      thread_id: string | null;
      status_message_id: string | null;
      context_branch: string | null;
      ori_session_id: string | null;
    } | undefined;

    if (!job) {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }

    const startedAt = Math.floor(Date.now() / 1000);
    const leaseUntil = startedAt + 1800;
    const claimed = db.prepare(`
      UPDATE jobs SET status = 'running', phase = 'preparing', worker_id = ?, lease_expires_at = ?, started_at = ?
      WHERE id = ? AND status = 'queued'
    `).run(workerId, leaseUntil, startedAt, job.id);

    if (claimed.changes === 0) continue;

    const runnerCfg = profile.runners[job.mode];
    const executionCfg = profile.execution ?? { mode: 'local', fallback: 'none', lock_key: `profile-${profileName}` };
    const lockPath = resolveLockPath(config.data_dir, config.heavy_lock_file, executionCfg.lock_key);
    const notifier = new DiscordRestNotifier(
      process.env.DISCORD_BOT_TOKEN,
      job.thread_id,
      job.status_message_id
    );
    const runDir = path.join(config.data_dir, 'worktrees', job.id);
    const mirrorDir = path.join(config.data_dir, 'mirrors', `${profileName}.git`);
    const logPath = path.join(config.data_dir, 'runs', `${job.id}.log`);
    const diffPath = path.join(config.data_dir, 'runs', `${job.id}.patch`);
    const testbed = profile.testbed;
    const testbedActive = Boolean(testbed?.enabled);
    const targetBranch = job.context_branch || profile.git.base_branch;
    const isLiveMode = executionCfg.workspace_mode === 'live';
    const workDir = isLiveMode ? (executionCfg.workspace_dir || '') : runDir;
    const rollbackOnFail = executionCfg.rollback_on_fail ?? true;
    const commitAndPr = executionCfg.commit_and_pr ?? !isLiveMode;
    let liveSnapshot: LiveSnapshot | null = null;
    let cleanupWorktree: (() => void) | null = null;
    let livePhase = 'preparing';
    let liveDetail = 'Munkakönyvtár és környezet előkészítése...';
    let agentSteps: StepItem[] = [];
    const pipelineSteps: StepItem[] =
      job.mode === 'pr'
        ? [
            { title: 'Repó előkészítése', status: 'in_progress' },
            { title: 'Agent futtatása', status: 'pending' },
            { title: 'Ellenőrzések futtatása', status: 'pending' },
            { title: 'Commit, push és PR nyitás', status: 'pending' },
          ]
        : [
            { title: 'Repó előkészítése', status: 'in_progress' },
            { title: 'Agent futtatása', status: 'pending' },
            { title: 'Válasz véglegesítése', status: 'pending' },
          ];

    const setStep = (idx: number, status: StepStatus) => {
      if (pipelineSteps[idx]) pipelineSteps[idx].status = status;
    };

    const baseNotify = () => ({
      jobId: job.id,
      profile: profileName,
      mode: job.mode,
      model: runnerCfg.model,
      status: 'running' as const,
      phase: livePhase,
      detail: liveDetail,
      steps: pipelineSteps.map((s) => ({ ...s })),
      agentSteps: agentSteps.map((s) => ({ ...s })),
      startedAt,
    });

    try {
      await notifier.updateStatus(baseNotify(), true);

      if (testbedActive && testbed?.pre_hook) {
        livePhase = 'running';
        liveDetail = `Pre-hook futtatása: ${testbed.pre_hook}`;
        await notifier.updateStatus(baseNotify(), true);
        fs.mkdirSync(runDir, { recursive: true });
        execSync(testbed.pre_hook, { cwd: runDir, stdio: 'pipe' });
      }

      const sshCmd = profile.git.ssh_key_path
        ? `ssh -i ${profile.git.ssh_key_path} -o StrictHostKeyChecking=accept-new`
        : undefined;
      const gitEnv = sshCmd ? { ...process.env, GIT_SSH_COMMAND: sshCmd } : process.env;

      const isCancelled = () => {
        const r = db.prepare('SELECT cancel_requested FROM jobs WHERE id = ?').get(job.id) as { cancel_requested: number } | undefined;
        return r?.cancel_requested === 1;
      };

      let result;
      let files: FileStat[] = [];

      if (executionCfg.mode === 'remote-api') {
        if (profile.mcp?.enabled && profile.mcp.required) {
          throw new Error(
            'MCP kötelező módban a remote-api végrehajtás nem támogatott; a job nem indul el.'
          );
        }
        livePhase = 'remote_running';
        liveDetail = `Remote API futtatás (${executionCfg.fallback ?? 'none'})...`;
        setStep(0, 'done');
        setStep(1, 'in_progress');
        db.prepare("UPDATE jobs SET phase = 'remote_running', runner = ?, model = ?, log_path = ? WHERE id = ?")
          .run('remote-api', runnerCfg.model, logPath, job.id);
        appendEvent(db, job.id, 'phase', { phase: 'remote_running', fallback: executionCfg.fallback ?? 'none' });
        await notifier.updateStatus(baseNotify(), true);

        result = await runRemoteExecution({
          jobId: job.id,
          profile: profileName,
          mode: job.mode,
          runner: runnerCfg,
          execution: executionCfg,
          repoUrl: profile.git.repo_url,
          baseBranch: targetBranch,
          prompt: job.prompt,
          sessionId: job.ori_session_id ?? undefined,
          isCancelled,
          onStatus: (phase, detail) => {
            livePhase = phase;
            liveDetail = detail;
            notifier.pushTrace(detail);
            void notifier.updateStatus(baseNotify());
          },
          onSteps: (steps) => {
            agentSteps = steps;
            void notifier.updateStatus(baseNotify());
          },
        });

        files = result.files;
        if (result.patch) {
          fs.writeFileSync(diffPath, result.patch, 'utf8');
        }
      } else if (isLiveMode) {
        if (!workDir || !fs.existsSync(workDir)) {
          throw new Error(`Live munkamappa nem található: ${workDir || '(üres workspace_dir)'}`);
        }

        const runLive = async () => {
          livePhase = 'reading';
          liveDetail = `Live munkamappa ellenőrzése (${workDir})...`;
          await notifier.updateStatus(baseNotify(), true);

          const preDirty = execFileSync('git', ['status', '--porcelain'], { cwd: workDir, encoding: 'utf8' }).trim();
          if (preDirty && (executionCfg.dirty_policy ?? 'abort') === 'abort') {
            throw new Error(`A live munkamappa (${workDir}) nem tiszta (dirty_policy=abort).`);
          }
          if (rollbackOnFail) {
            liveSnapshot = createLiveSnapshot(workDir, preDirty);
          }

          const apiKey = process.env[profile.env.openrouter_key_env] ?? '';
          if (!apiKey) throw new Error(`Hiányzó env kulcs: ${profile.env.openrouter_key_env}`);

          setStep(0, 'done');
          setStep(1, 'in_progress');
          livePhase = 'starting';
          liveDetail = `Agent indítása live módban (${runnerCfg.adapter} / ${runnerCfg.model})...`;
          db.prepare("UPDATE jobs SET phase = 'running', runner = ?, model = ?, log_path = ? WHERE id = ?")
            .run(runnerCfg.adapter, runnerCfg.model, logPath, job.id);
          appendEvent(db, job.id, 'phase', { phase: 'running', workspaceMode: 'live', workDir });
          await notifier.updateStatus(baseNotify(), true);

          const mcpSession = profile.mcp?.enabled
            ? await prepareMcpSession({
                profileName,
                jobId: job.id,
                mode: job.mode,
                workspaceDir: workDir,
                runner: runnerCfg,
                mcp: profile.mcp,
                env: process.env,
                deadlineAt: Math.floor(Date.now() / 1000) + (runnerCfg.timeout_sec ?? 300) + 120,
              })
            : null;
          let res;
          try {
            res = await runAgent({
              mode: job.mode,
              runner: runnerCfg,
              prompt: job.prompt,
              cwd: workDir,
              homeDir: profile.env.home_dir,
              openRouterApiKey: apiKey,
              logPath,
              sessionId: job.ori_session_id ?? undefined,
              isCancelled,
              mcpConfigPath: mcpSession?.mcpConfigPath,
              scrubEnvKeys: mcpSession ? [mcpSession.controlTokenEnv] : undefined,
              onLine: (line) => {
                notifier.pushTrace(line);
                liveDetail = line;
                void notifier.updateStatus(baseNotify());
              },
              onStatus: (update) => {
                livePhase = update.phase;
                liveDetail = update.detail;
                if (update.rawLine) notifier.pushTrace(update.rawLine);
                void notifier.updateStatus(baseNotify());
              },
              onSteps: (steps) => {
                agentSteps = steps;
                void notifier.updateStatus(baseNotify());
              },
            });
          } finally {
            await mcpSession?.close();
          }

          const numstatRaw = execFileSync('git', ['diff', '--numstat'], { cwd: workDir, encoding: 'utf8' });
          files = parseNumstat(numstatRaw);
          const patchRaw = execFileSync('git', ['diff'], { cwd: workDir, encoding: 'utf8' });
          fs.writeFileSync(diffPath, patchRaw, 'utf8');
          return res;
        };

        result = await withHeavyLock(
          lockPath,
          () => {
            db.prepare("UPDATE jobs SET status = 'waiting_lock', phase = 'waiting_lock' WHERE id = ?").run(job.id);
            void notifier.updateStatus(
              {
                ...baseNotify(),
                status: 'waiting_lock',
                phase: 'waiting_lock',
                detail: `Live mappa lockra várakozás (${workDir})...`,
              },
              true
            );
          },
          runLive
        );
      } else {
        livePhase = 'reading';
        liveDetail = `Repó előkészítése (${targetBranch})...`;
        await notifier.updateStatus(baseNotify(), true);

        try {
          cleanupWorktree = prepareWorktree(mirrorDir, runDir, profile.git.repo_url, targetBranch, gitEnv);
        } catch {
          fs.rmSync(runDir, { recursive: true, force: true });
          fs.mkdirSync(runDir, { recursive: true });
          execFileSync('git', ['clone', '--depth', '1', '-b', targetBranch, profile.git.repo_url, runDir], {
            env: gitEnv,
            stdio: 'pipe',
          });
        }

        const apiKey = process.env[profile.env.openrouter_key_env] ?? '';
        if (!apiKey) throw new Error(`Hiányzó env kulcs: ${profile.env.openrouter_key_env}`);

        setStep(0, 'done');
        setStep(1, 'in_progress');
        livePhase = 'starting';
        liveDetail = `Agent indítása (${runnerCfg.adapter} / ${runnerCfg.model})...`;
        db.prepare("UPDATE jobs SET phase = 'running', runner = ?, model = ?, log_path = ? WHERE id = ?")
          .run(runnerCfg.adapter, runnerCfg.model, logPath, job.id);
        appendEvent(db, job.id, 'phase', { phase: 'running', testbed: testbedActive, branch: targetBranch });
        await notifier.updateStatus(baseNotify(), true);

        const mcpSession = profile.mcp?.enabled
          ? await prepareMcpSession({
              profileName,
              jobId: job.id,
              mode: job.mode,
              workspaceDir: runDir,
              runner: runnerCfg,
              mcp: profile.mcp,
              env: process.env,
              deadlineAt: Math.floor(Date.now() / 1000) + (runnerCfg.timeout_sec ?? 300) + 120,
            })
          : null;
        try {
          result = await runAgent({
            mode: job.mode,
            runner: runnerCfg,
            prompt: job.prompt,
            cwd: runDir,
            homeDir: profile.env.home_dir,
            openRouterApiKey: apiKey,
            logPath,
            sessionId: job.ori_session_id ?? undefined,
            isCancelled,
            mcpConfigPath: mcpSession?.mcpConfigPath,
            scrubEnvKeys: mcpSession ? [mcpSession.controlTokenEnv] : undefined,
            onLine: (line) => {
              notifier.pushTrace(line);
              liveDetail = line;
              void notifier.updateStatus(baseNotify());
            },
            onStatus: (update) => {
              livePhase = update.phase;
              liveDetail = update.detail;
              if (update.rawLine) notifier.pushTrace(update.rawLine);
              void notifier.updateStatus(baseNotify());
            },
            onSteps: (steps) => {
              agentSteps = steps;
              void notifier.updateStatus(baseNotify());
            },
          });
        } finally {
          await mcpSession?.close();
        }

        const numstatRaw = execFileSync('git', ['diff', '--numstat'], { cwd: runDir, encoding: 'utf8' });
        files = parseNumstat(numstatRaw);
        const patchRaw = execFileSync('git', ['diff'], { cwd: runDir, encoding: 'utf8' });
        fs.writeFileSync(diffPath, patchRaw, 'utf8');
      }

      if (supportsOriSession && result.sessionId) {
        db.prepare('UPDATE jobs SET ori_session_id = ? WHERE id = ?').run(result.sessionId, job.id);
      }

      if (result.cancelled) {
        let rolledBack = false;
        if (isLiveMode && rollbackOnFail && liveSnapshot) {
          rolledBack = restoreLiveSnapshot(workDir, liveSnapshot);
        }
        db.prepare("UPDATE jobs SET status = 'cancelled', phase = 'cancelled', finished_at = ? WHERE id = ?")
          .run(Math.floor(Date.now() / 1000), job.id);
        await notifier.updateStatus(
          {
            jobId: job.id,
            profile: profileName,
            mode: job.mode,
            model: runnerCfg.model,
            status: 'cancelled',
            phase: 'cancelled',
            detail: rolledBack
              ? 'A futás meg lett szakítva, live mappa visszaállítva.'
              : 'A futás meg lett szakítva.',
            steps: pipelineSteps.map((s) => ({ ...s })),
            agentSteps: agentSteps.map((s) => ({ ...s })),
            startedAt,
          },
          true
        );
        await notifier.sendFinal(
          rolledBack
            ? `Job megszakítva (\`${job.id}\`), a live munkamappa visszaállítva a prompt előtti állapotra.`
            : `Job megszakítva (\`${job.id}\`).`
        );
        continue;
      }

      if (result.exitCode !== 0) {
        setStep(1, 'failed');
        throw new Error(`Agent hibával lépett ki (exit=${result.exitCode}): ${result.summaryShort ?? result.summary.slice(0, 600)}`);
      }
      setStep(1, 'done');

      const insertFile = db.prepare(
        'INSERT OR REPLACE INTO job_files (job_id, file_path, additions, deletions) VALUES (?, ?, ?, ?)'
      );
      for (const f of files) insertFile.run(job.id, f.file_path, f.additions, f.deletions);

      if (job.mode !== 'pr') {
        if (executionCfg.mode === 'local' && !isLiveMode && fs.existsSync(workDir)) {
          const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: workDir, encoding: 'utf8' }).trim();
          if (dirty) {
            throw new Error(`${job.mode} módban tilos munkakönyvtár-módosítást hagyni.`);
          }
        }
        setStep(2, 'done');
        const planSummary = job.mode === 'plan' ? (result.planSummary ?? result.summary) : null;
        db.prepare(`
          UPDATE jobs SET status = 'completed', phase = 'done', exit_code = ?, diff_path = ?, plan_summary = ?, finished_at = ?
          WHERE id = ?
        `).run(
          result.exitCode,
          fs.existsSync(diffPath) ? diffPath : null,
          planSummary,
          Math.floor(Date.now() / 1000),
          job.id
        );
        await notifier.updateStatus(
          {
            jobId: job.id,
            profile: profileName,
            mode: job.mode,
            model: runnerCfg.model,
            status: 'completed',
            phase: 'done',
            detail: result.summaryShort ?? result.summary.slice(0, 350),
            steps: pipelineSteps.map((s) => ({ ...s })),
            agentSteps: agentSteps.map((s) => ({ ...s })),
            files,
            startedAt,
          },
          true
        );
        await notifier.sendFinal(
          job.mode === 'plan'
            ? `${result.summary}\n\n_PR indításához írd a threadbe: \`!pr\` (vagy \`!pr <kiegészítő instrukció>\`)._`
            : result.summary
        );
        continue;
      }

      if (executionCfg.mode === 'local' && fs.existsSync(workDir)) {
        if (hasForbiddenChanges(workDir)) {
          throw new Error('Tiltott fájl (.env / kulcs) módosítás észlelve, művelet megszakítva.');
        }

        if (profile.checks?.enabled && profile.checks.commands.length > 0) {
          setStep(2, 'in_progress');
          const runChecks = async () => {
            db.prepare("UPDATE jobs SET status = 'running', phase = 'testing' WHERE id = ?").run(job.id);
            await notifier.updateStatus(
              {
                jobId: job.id,
                profile: profileName,
                mode: job.mode,
                model: runnerCfg.model,
                status: 'running',
                phase: 'testing',
                detail: 'Ellenőrző parancsok futtatása...',
                steps: pipelineSteps.map((s) => ({ ...s })),
                agentSteps: agentSteps.map((s) => ({ ...s })),
                files,
                startedAt,
              },
              true
            );
            for (const cmd of profile.checks!.commands) {
              execSync(cmd, { cwd: workDir, stdio: 'pipe' });
            }
          };

          if (isLiveMode) {
            await runChecks();
          } else {
            await withHeavyLock(
              lockPath,
              () => {
                db.prepare("UPDATE jobs SET status = 'waiting_lock', phase = 'waiting_lock' WHERE id = ?").run(job.id);
                void notifier.updateStatus(
                  {
                    jobId: job.id,
                    profile: profileName,
                    mode: job.mode,
                    model: runnerCfg.model,
                    status: 'waiting_lock',
                    phase: 'waiting_lock',
                    detail: 'Heavy lockra várakozás...',
                    steps: pipelineSteps.map((s) => ({ ...s })),
                    agentSteps: agentSteps.map((s) => ({ ...s })),
                    files,
                    startedAt,
                  },
                  true
                );
              },
              runChecks
            );
          }
          setStep(2, 'done');
        } else {
          setStep(2, 'done');
        }

        if (isLiveMode && !commitAndPr) {
          setStep(3, 'done');
          db.prepare(`
            UPDATE jobs SET status = 'completed', phase = 'done', exit_code = ?, diff_path = ?, finished_at = ?
            WHERE id = ?
          `).run(result.exitCode, fs.existsSync(diffPath) ? diffPath : null, Math.floor(Date.now() / 1000), job.id);
          appendEvent(db, job.id, 'live_completed', { workDir, filesCount: files.length });
          await notifier.updateStatus(
            {
              jobId: job.id,
              profile: profileName,
              mode: job.mode,
              model: runnerCfg.model,
              status: 'completed',
              phase: 'done',
              detail: `Live módosítás kész (${workDir})`,
              steps: pipelineSteps.map((s) => ({ ...s })),
              agentSteps: agentSteps.map((s) => ({ ...s })),
              files,
              startedAt,
            },
            true
          );
          await notifier.sendFinal(`Live futás kész (\`${job.id}\`, mappa: \`${workDir}\`):\n${result.summary}`);
          continue;
        }

        setStep(3, 'in_progress');
        await notifier.updateStatus(
          {
            jobId: job.id,
            profile: profileName,
            mode: job.mode,
            model: runnerCfg.model,
            status: 'running',
            phase: 'pr_opening',
            detail: 'Git commit, push és PR nyitás...',
            steps: pipelineSteps.map((s) => ({ ...s })),
            agentSteps: agentSteps.map((s) => ({ ...s })),
            files,
            startedAt,
          },
          true
        );

        const branchName = job.context_branch || `${profile.git.branch_prefix}${job.id}`;
        const ghToken = process.env[profile.git.gh_token_env];
        const pushEnv = { ...gitEnv, ...(ghToken ? { GH_TOKEN: ghToken } : {}) };
        runCommand('git', ['checkout', '-B', branchName], { cwd: workDir });
        runCommand('git', ['add', '-A'], { cwd: workDir });

        if (hasStagedChanges(workDir)) {
          const identity = resolveGitIdentity(workDir, pushEnv, {
            name: profile.git.author_name,
            email: profile.git.author_email,
          });
          appendEvent(db, job.id, 'git_identity', {
            name: identity.name,
            email: identity.email,
            source: identity.source,
          });
          const commitEnv = {
            ...pushEnv,
            GIT_AUTHOR_NAME: identity.name,
            GIT_AUTHOR_EMAIL: identity.email,
            GIT_COMMITTER_NAME: identity.name,
            GIT_COMMITTER_EMAIL: identity.email,
          };
          runCommand(
            'git',
            [
              '-c', `user.name=${identity.name}`,
              '-c', `user.email=${identity.email}`,
              '-c', 'commit.gpgsign=false',
              'commit',
              '--no-verify',
              '-m',
              `feat(forgebot): ${job.id}`,
            ],
            { cwd: workDir, env: commitEnv }
          );
        }

        runCommand('git', ['push', '-u', 'origin', branchName], { cwd: workDir, env: pushEnv });

        let prUrl = job.context_branch ? findExistingPrUrl(workDir, branchName, pushEnv) : null;
        if (!prUrl) {
          const prArgs = [
            'pr', 'create',
            '--base', profile.git.base_branch,
            '--head', branchName,
            '--title', `forgebot: ${job.id}`,
            '--body', result.summary.slice(0, 60000),
          ];
          if (profile.git.draft_pr) prArgs.push('--draft');
          prUrl = runCommand('gh', prArgs, { cwd: workDir, env: pushEnv }).trim();
        }

        setStep(3, 'done');
        db.prepare(`
          UPDATE jobs SET status = 'pr_opened', phase = 'done', branch_name = ?, pr_url = ?, exit_code = ?, diff_path = ?, finished_at = ?
          WHERE id = ?
        `).run(branchName, prUrl, result.exitCode, diffPath, Math.floor(Date.now() / 1000), job.id);
        appendEvent(db, job.id, 'pr_opened', { prUrl, branchName, resumed: Boolean(job.context_branch) });
        await notifier.updateStatus(
          {
            jobId: job.id,
            profile: profileName,
            mode: job.mode,
            model: runnerCfg.model,
            status: 'pr_opened',
            phase: 'done',
            detail: job.context_branch ? `PR frissítve: ${prUrl}` : `PR megnyitva: ${prUrl}`,
            steps: pipelineSteps.map((s) => ({ ...s })),
            agentSteps: agentSteps.map((s) => ({ ...s })),
            files,
            startedAt,
          },
          true
        );
        await notifier.sendFinal(job.context_branch ? `PR frissítve: ${prUrl}` : `PR megnyitva: ${prUrl}`);
      } else {
        db.prepare(`
          UPDATE jobs SET status = 'completed', phase = 'remote_done', exit_code = ?, diff_path = ?, finished_at = ?
          WHERE id = ?
        `).run(result.exitCode, fs.existsSync(diffPath) ? diffPath : null, Math.floor(Date.now() / 1000), job.id);
        await notifier.updateStatus(
          {
            jobId: job.id,
            profile: profileName,
            mode: job.mode,
            model: runnerCfg.model,
            status: 'completed',
            phase: 'remote_done',
            detail: result.summaryShort ?? result.summary.slice(0, 350),
            files,
            startedAt,
          },
          true
        );
        await notifier.sendFinal(`Remote futás kész (\`${job.id}\`): ${result.summary}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      let rolledBack = false;
      if (isLiveMode && rollbackOnFail && liveSnapshot && workDir) {
        rolledBack = restoreLiveSnapshot(workDir, liveSnapshot);
      }
      for (const s of pipelineSteps) {
        if (s.status === 'in_progress') s.status = 'failed';
      }
      console.error(`[worker v${WORKER_VER}] job=${job.id} failed log=${logPath}: ${msg}`);
      db.prepare(`
        UPDATE jobs SET status = 'failed', phase = 'failed', error_message = ?, finished_at = ?
        WHERE id = ?
      `).run(msg.slice(0, 1000), Math.floor(Date.now() / 1000), job.id);
      appendEvent(db, job.id, 'failed', { error: msg, rolledBack });
      upsertHeartbeat(db, workerId, profileName, 'idle', null, msg);
      await notifier.updateStatus(
        {
          jobId: job.id,
          profile: profileName,
          mode: job.mode,
          model: runnerCfg.model,
          status: 'failed',
          phase: 'failed',
          detail: rolledBack ? `${msg.slice(0, 280)} (live mappa visszaállítva)` : msg.slice(0, 350),
          steps: pipelineSteps.map((s) => ({ ...s })),
          agentSteps: agentSteps.map((s) => ({ ...s })),
          startedAt,
        },
        true
      );
      await notifier.sendFinal(
        rolledBack
          ? `Hiba (\`${job.id}\`) — a live munkamappa visszaállítva a prompt előtti állapotra:\n${msg}`
          : `Hiba (\`${job.id}\`): ${msg}`
      );
    } finally {
      if (testbedActive && testbed?.post_hook) {
        try {
          execSync(testbed.post_hook, { stdio: 'pipe' });
        } catch {}
      }
      if (!isLiveMode) {
        if (cleanupWorktree) {
          cleanupWorktree();
        } else if (fs.existsSync(runDir)) {
          fs.rmSync(runDir, { recursive: true, force: true });
        }
      }
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});