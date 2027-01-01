// Ambient GitHub credential detection + preflight. Never prints/logs the token.
import { execFileSync } from 'node:child_process';

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, ...opts }).trim();
}

/**
 * First found wins: GH_TOKEN/GITHUB_TOKEN env, `gh auth token`, git credential/SSH (push only).
 * @returns {{source: 'env'|'gh'|'git'|'none', token?: string, canCreatePr: boolean}}
 */
export function detectCredentials({ env = process.env, exec = run } = {}) {
  const envToken = env.GH_TOKEN || env.GITHUB_TOKEN;
  if (envToken) return { source: 'env', token: envToken, canCreatePr: true };
  try {
    const token = exec('gh', ['auth', 'token']);
    if (token) return { source: 'gh', token, canCreatePr: true };
  } catch {
    /* gh missing or logged out: fall through */
  }
  try {
    exec('git', ['config', '--get', 'credential.helper']);
    return { source: 'git', canCreatePr: false };
  } catch {
    /* no helper */
  }
  try {
    exec('ssh-add', ['-l']);
    return { source: 'git', canCreatePr: false };
  } catch {
    return { source: 'none', canCreatePr: false };
  }
}

/** Env for child processes: token passed only via environment. */
export function childEnv(creds, base = process.env) {
  return creds.token ? { ...base, GH_TOKEN: creds.token } : { ...base };
}

/**
 * Preflight before G5 / github: fetches.
 * @returns {{ok: boolean, account?: string, push?: boolean, fork?: string, loginHint?: string, error?: string}}
 */
export function preflight(repo, { exec = run, creds = detectCredentials({ exec }) } = {}) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return { ok: false, error: `Invalid repo "${repo}"` };
  if (!creds.canCreatePr) {
    return { ok: false, loginHint: 'gh auth login --hostname github.com --git-protocol https', error: 'No GitHub API credentials found (GH_TOKEN, GITHUB_TOKEN or gh CLI).' };
  }
  const env = childEnv(creds);
  let account;
  try {
    account = exec('gh', ['api', 'user', '--jq', '.login'], { env });
  } catch (err) {
    return { ok: false, loginHint: 'gh auth login', error: `gh auth check failed: ${String(err.stderr || err.message).split('\n')[0]}` };
  }
  let push;
  try {
    push = exec('gh', ['api', `repos/${repo}`, '--jq', '.permissions.push'], { env }) === 'true';
  } catch {
    return { ok: false, account, error: `Account ${account} cannot read ${repo}.` };
  }
  if (push) return { ok: true, account, push: true };
  return { ok: true, account, push: false, fork: `${account}/${repo.split('/')[1]}` };
}
