import fs from 'node:fs';
import path from 'node:path';
import { githubRepo } from './paths.mjs';

const PUSH_FORBIDDEN_FLAGS = /^(-f|--force|--force-with-lease.*|--force-if-includes|--mirror|--all|--tags|--delete|-d|--prune|-o|--push-option.*|--follow-tags|--repo.*|--receive-pack.*|--exec.*)$/;

export const PROTECTED_BRANCHES = new Set(['main', 'master', 'develop', 'trunk', 'release', 'production', 'prod', 'staging']);

/**
 * Destination branch names of `git push` args (after remote). A bare `HEAD` refspec is resolved through
 * `resolveHead()`, which returns the named branches HEAD is on (or a falsy value when it cannot tell, e.g. detached).
 */
export function pushDestinations(args, resolveHead = () => null) {
  const positional = args.filter((a) => !a.startsWith('-'));
  const flags = args.filter((a) => a.startsWith('-'));
  const bad = flags.find((f) => PUSH_FORBIDDEN_FLAGS.test(f));
  if (bad) return { error: `git push ${bad} is not allowed` };
  if (positional.length < 2) return { error: 'git push must name a remote and an explicit branch (e.g. git push -u origin b2a/<run>/<task>)' };
  const [remote, ...refspecs] = positional;
  const dests = [];
  for (const r of refspecs) {
    if (r.startsWith('+')) return { error: `forced refspec ${r} is not allowed` };
    if (r.startsWith(':')) return { error: `deleting refspec ${r} is not allowed` };
    const parts = r.split(':');
    if (parts.length > 2) return { error: `invalid refspec ${r}` };
    if (r === 'HEAD') {
      const branches = resolveHead();
      if (!branches?.length) return { error: `ambiguous push destination ${r}: HEAD is detached or its branch could not be read; name a branch explicitly` };
      dests.push(...branches);
      continue;
    }
    let dest = parts[parts.length - 1].replace(/^refs\/heads\//, '');
    if (dest === 'HEAD' || dest.startsWith('refs/')) return { error: `ambiguous push destination ${r}; name a branch explicitly` };
    dests.push(dest);
  }
  return { remote, dests };
}

/** Every repo a push to `remote` would reach (all push URLs), or null if any URL is unidentifiable. */
export function pushRepos(remote, cwd, exec) {
  let urls = [remote];
  if (!/[:/]/.test(remote)) {
    try {
      urls = exec('git', ['-C', cwd, 'remote', 'get-url', '--push', '--all', remote]).split('\n').map((u) => u.trim()).filter(Boolean);
    } catch {
      return null;
    }
  }
  const repos = urls.map(githubRepo);
  return repos.length && repos.every(Boolean) ? repos : null;
}

/**
 * Repos a push may reach when the command may run in any of `bases` (ctx.cwd plus earlier `cd` targets).
 * A base that exists but is not a git repo is skipped: a push there fails. Any other unresolvable base makes
 * the result null (unidentified), and so does having no git repo among the bases.
 */
export function pushReposAcross(remote, cwdOverride, bases, pendingWorktrees, exec, existsSync = fs.existsSync) {
  const dirs = [...new Set(bases.map((b) => (cwdOverride ? path.resolve(b, cwdOverride) : b)))];
  if (dirs.length === 1) { // no cd in the command: the push runs in this one directory
    const dir = dirs[0];
    const repos = pushRepos(remote, pendingWorktrees.get(dir) ?? dir, exec);
    return { repos, missingDir: !repos && !pendingWorktrees.has(dir) && !existsSync(dir) ? dir : null };
  }
  const repos = new Set();
  let resolved = 0;
  for (const dir of dirs) {
    const repoDir = pendingWorktrees.get(dir);
    if (!repoDir && !existsSync(dir)) return { repos: null, missingDir: dir };
    if (!repoDir) {
      try { exec('git', ['-C', dir, 'rev-parse', '--git-dir']); } catch { continue; } // not a repo: the push fails there
    }
    const r = pushRepos(remote, repoDir ?? dir, exec);
    if (!r) return { repos: null, missingDir: null };
    r.forEach((x) => repos.add(x));
    resolved++;
  }
  return { repos: resolved ? [...repos] : null, missingDir: null };
}

/**
 * Repos of the generated project: the project root's origin, or, when the root is not itself
 * a git repo (a workspace holding several repos), the GitHub origin of each repo directly inside it.
 * @returns {Set<string>} lowercase owner/repo
 */
export function resolveProjectRepos(projectRoot, exec, { fsImpl = fs } = {}) {
  const originOf = (dir) => {
    try {
      return githubRepo(exec('git', ['-C', dir, 'remote', 'get-url', 'origin']));
    } catch {
      return null; // no remote yet
    }
  };
  if (fsImpl.existsSync(path.join(projectRoot, '.git'))) {
    const own = originOf(projectRoot);
    return new Set(own ? [own] : []);
  }
  const repos = new Set();
  let entries;
  try {
    entries = fsImpl.readdirSync(projectRoot, { withFileTypes: true });
  } catch {
    return repos;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const dir = path.join(projectRoot, e.name);
    if (!fsImpl.existsSync(path.join(dir, '.git'))) continue;
    const repo = originOf(dir);
    if (repo) repos.add(repo);
  }
  return repos;
}
