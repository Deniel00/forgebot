import { execFileSync } from 'node:child_process';

export interface GitIdentity {
  name: string;
  email: string;
  source: string;
}

export interface GitIdentityOverride {
  name?: string;
  email?: string;
}

const FALLBACK_NAME = 'ForgeBot';
const FALLBACK_EMAIL = 'forgebot@localhost';

function tryExec(file: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): string | null {
  try {
    const out = execFileSync(file, args, {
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

function gitConfigValue(cwd: string, key: string, env: NodeJS.ProcessEnv, localOnly = false): string | null {
  return tryExec('git', ['-C', cwd, 'config', ...(localOnly ? ['--local'] : []), '--get', key], cwd, env);
}

function ghIdentity(workDir: string, env: NodeJS.ProcessEnv): { name?: string | null; email?: string | null } {
  const raw = tryExec(
    'gh',
    ['api', 'user', '--jq', '[.login, (.name // ""), (.id | tostring)] | @tsv'],
    workDir,
    env
  );
  if (!raw) return {};
  const [login, fullName, id] = raw.split('\t').map((s) => s.trim());
  if (!login) return {};
  return {
    name: fullName || login,
    email: id ? `${id}+${login}@users.noreply.github.com` : null,
  };
}

/**
 * Resolves a git commit author identity without ever failing:
 * profile override -> worktree git config -> worker repo local config ->
 * last commit author in worktree -> gh auth/config -> built-in bot fallback.
 */
export function resolveGitIdentity(
  workDir: string,
  env: NodeJS.ProcessEnv,
  override?: GitIdentityOverride
): GitIdentity {
  let name: string | undefined;
  let email: string | undefined;
  const sources: string[] = [];

  const take = (source: string, candidate: { name?: string | null; email?: string | null }) => {
    let used = false;
    const candidateName = candidate.name?.trim();
    const candidateEmail = candidate.email?.trim();
    if (!name && candidateName) {
      name = candidateName;
      used = true;
    }
    if (!email && candidateEmail) {
      email = candidateEmail;
      used = true;
    }
    if (used && !sources.includes(source)) sources.push(source);
  };

  take('profile.git.author', { name: override?.name, email: override?.email });

  if (!name || !email) {
    take('worktree-config', {
      name: gitConfigValue(workDir, 'user.name', env),
      email: gitConfigValue(workDir, 'user.email', env),
    });
  }

  if (!name || !email) {
    const workerDir = process.cwd();
    take('worker-repo-config', {
      name: gitConfigValue(workerDir, 'user.name', env, true),
      email: gitConfigValue(workerDir, 'user.email', env, true),
    });
  }

  if (!name || !email) {
    take('worktree-last-commit', {
      name: tryExec('git', ['-C', workDir, 'log', '-1', '--format=%an'], workDir, env),
      email: tryExec('git', ['-C', workDir, 'log', '-1', '--format=%ae'], workDir, env),
    });
  }

  if (!name || !email) {
    take('gh-auth', ghIdentity(workDir, env));
  }

  const usedFallback = !name || !email;
  if (!name) name = FALLBACK_NAME;
  if (!email) email = FALLBACK_EMAIL;
  if (usedFallback) sources.push('fallback');

  return { name, email, source: sources.join('+') || 'fallback' };
}
