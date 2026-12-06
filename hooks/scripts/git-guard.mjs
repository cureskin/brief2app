#!/usr/bin/env node
// PreToolUse (Bash) guard: restrict git/gh during a brief2app run to the allowed set.
// Allowed targets: the generated project's own repo (b2a/* branches) and the resolved
// self-improvement target or the user's fork (improve/* branches). Fails closed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runHook, isMain, projectRootOf, activeRun, readJsonSafe, allow, deny, hookLog } from './_hook.mjs';
import { segments, stripPrefix, SHELL_WRAPPERS, LITERAL } from './shell-parse.mjs';
import { parseRepo, resolveTarget } from '../../lib/improve-target.mjs';

export const GIT_ALLOWED = new Set([
  'clone', 'fetch', 'checkout', 'switch', 'branch', 'add', 'commit', 'diff', 'log', 'status', 'merge', 'rebase', 'worktree',
  // read-only additions, see docs/DEVIATIONS.md
  'show', 'rev-parse', 'ls-files', 'ls-tree',
  // local rename staged like add + rm; review fixes move files (e.g. tests beside the source)
  'mv',
  // local delete staged in one step, the same as rm <file> then git add <file>; never touches a remote
  'rm',
  // local history repair for the integrator's rollback steps; pushes stay restricted
  'revert', 'reset',
]);
const GIT_GLOBAL_OPTS_WITH_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const PUSH_FORBIDDEN_FLAGS = /^(-f|--force|--force-with-lease.*|--force-if-includes|--mirror|--all|--tags|--delete|-d|--prune|-o|--push-option.*|--follow-tags|--repo.*|--receive-pack.*|--exec.*)$/;
const PROTECTED_BRANCHES = new Set(['main', 'master', 'develop', 'trunk', 'release', 'production', 'prod', 'staging']);

/** Parse `git [global opts] <sub> args...` */
export function parseGit(seg) {
  let i = 1;
  let cwdOverride = null;
  while (i < seg.length && seg[i].startsWith('-')) {
    // --config-env sets config from an env var we cannot see: reject outright
    if (/^--config-env(=|$)/.test(seg[i])) return { sub: null, args: [], cwdOverride, unsafe: 'git --config-env is not allowed' };
    if (GIT_GLOBAL_OPTS_WITH_ARG.has(seg[i])) {
      if (seg[i] === '-C') cwdOverride = seg[i + 1];
      if (seg[i] === '-c' && /^(alias\.|core\.sshCommand|core\.hooksPath|credential\.|url\.|remote\.|include)/i.test(seg[i + 1] || '')) {
        return { sub: null, args: [], cwdOverride, unsafe: `git -c ${seg[i + 1]} is not allowed` };
      }
      i += 2;
    } else i += 1;
  }
  return { sub: seg[i], args: seg.slice(i + 1), cwdOverride, globals: seg.slice(1, i) };
}

/** Destination branch names of `git push` args (after remote). */
export function pushDestinations(args) {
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
    let dest = parts[parts.length - 1].replace(/^refs\/heads\//, '');
    if (dest === 'HEAD' || dest.startsWith('refs/')) return { error: `ambiguous push destination ${r}; name a branch explicitly` };
    dests.push(dest);
  }
  return { remote, dests };
}

// Only GitHub URLs identify a repo; a bare owner/repo as a URL is a local path.
const githubRepo = (url) => (/^(https:\/\/github\.com\/|git@github\.com:)/.test(url) ? parseRepo(url)?.toLowerCase() : null);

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

const PULL_ALLOWED_FLAGS = new Set(['--ff-only', '-q', '--quiet', '-v', '--verbose']);
const PLAIN_REF = /^[A-Za-z0-9._/-]+$/;

/** null if `git pull` is a plain fast-forward-only pull, else the reason it is denied. */
export function checkPull(g) {
  if (g.globals.some((a) => a === '-c' || a.startsWith('-c'))) return 'git -c ... pull is not allowed during a brief2app run (config could change how pull integrates)';
  if (!g.args.includes('--ff-only')) return 'git pull is allowed only with --ff-only during a brief2app run';
  for (const a of g.args) {
    if (a === '--') return 'git pull with -- is not allowed during a brief2app run';
    if (a.startsWith('-')) {
      if (!PULL_ALLOWED_FLAGS.has(a)) return `git pull ${a} is not allowed during a brief2app run (allowed: --ff-only, -q, -v)`;
      continue;
    }
    // remote and branch names only: no +force, no src:dst refspecs, no URLs or paths with special characters
    if (!PLAIN_REF.test(a) || a.startsWith('/') || a.includes('..')) return `git pull ${a} is not allowed during a brief2app run (use a remote name and plain branch names)`;
  }
  return null;
}

const GIT_REMOTE_READONLY = new Set(['get-url', 'show']);
// Local only: set the working tree aside and bring it back (prove a test fails without a fix, switch branch with
// uncommitted work). drop and clear delete saved work and stay denied; branch would create a branch from a stash.
const GIT_STASH_ALLOWED = new Set(['push', 'save', 'pop', 'apply', 'list', 'show']);

const defaultExec = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim();

function flagValue(args, names) {
  for (let i = 0; i < args.length; i++) {
    for (const n of names) {
      if (args[i] === n) return args[i + 1];
      if (args[i].startsWith(`${n}=`)) return args[i].slice(n.length + 1);
    }
  }
  return undefined;
}

/** Path argument of `git worktree add [options] <path> [<commit-ish>]`, or null. */
export function worktreeAddPath(args) {
  if (args[0] !== 'add') return null;
  for (let i = 1; i < args.length; i++) {
    if (/^(-b|-B|--reason)$/.test(args[i])) { i++; continue; }
    if (args[i] === '--') return args[i + 1] ?? null;
    if (!args[i].startsWith('-')) return args[i];
  }
  return null;
}

const COMMENT_ENDPOINT = /^\/?repos\/([^/]+\/[^/]+)\/(pulls\/\d+\/comments\/\d+\/replies|issues\/\d+\/comments)$/;

/**
 * `gh api` POST that replies to a review comment or adds a PR conversation comment on a workspace repo.
 * Returns undefined when the command is not a comment endpoint (normal gh api rules apply), null when allowed,
 * else the reason it is denied. Allowed: one `-f|--raw-field body=...` field, optional -X/--method POST, --jq/-q,
 * --silent; nothing that reads files (-F, --input), sets headers or changes the host.
 */
export function checkCommentPost(seg, projectRepos) {
  const args = seg.slice(seg.indexOf('api') + 1);
  let endpoint; let method; const fields = []; let other = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const [flag, inline] = a.startsWith('-') && a.includes('=') && !/^-[a-zA-Z]$/.test(a.split('=')[0]) ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const value = () => (inline !== undefined ? inline : args[++i]);
    if (flag === '-X' || flag === '--method') method = String(value()).toUpperCase();
    else if (flag === '-f' || flag === '--raw-field') fields.push(String(value()));
    else if (flag === '--jq' || flag === '-q') value();
    else if (flag === '--silent') { /* no output */ }
    else if (a.startsWith('-')) other = other || a;
    else if (endpoint === undefined) endpoint = a;
    else other = other || a;
  }
  const m = COMMENT_ENDPOINT.exec(endpoint || '');
  const posting = (method ?? (fields.length ? 'POST' : 'GET')) === 'POST';
  if (!m) {
    if (posting && /\/(issues|pulls)\/[^/]+\/comments(\/|$)/.test(endpoint || '')) {
      return 'gh api comment POST needs a literal endpoint, repos/<owner>/<repo>/issues/<n>/comments or repos/<owner>/<repo>/pulls/<n>/comments/<id>/replies (numbers, no shell variables), as one command with exactly one -f body=... (keep single quotes out of the text)';
    }
    return undefined;
  }
  if (!posting) return undefined;
  if (!projectRepos.has(m[1].toLowerCase())) return `gh api comment POST against ${m[1]} is not allowed (workspace repos only)`;
  if (other) return `gh api comment POST: ${other} is not allowed (only -f body=..., -X POST, --jq, --silent)`;
  if (fields.length !== 1 || !fields[0].startsWith('body=')) return 'gh api comment POST takes exactly one field: -f body=...';
  return null;
}

const REF_CREATE_ENDPOINT = /^\/?repos\/([^/]+\/[^/]+)\/git\/refs$/;
const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)[A-Za-z0-9._/-]+(?<![/.])$/;

/**
 * `gh api` POST to repos/<owner>/<repo>/git/refs that creates a new branch on a workspace repo, e.g. the deploy
 * branches (test, release-candidate, staging.dist, production) a human asks for. GitHub refuses the call when the
 * ref already exists, so it can only add a branch, never move or overwrite one; updating (PATCH) and deleting refs
 * stay denied. Returns undefined when the command is not this endpoint, null when allowed, else the reason.
 * Allowed: exactly `-f ref=refs/heads/<name>` and `-f sha=<40-hex>`, optional -X/--method POST, --jq/-q, --silent.
 */
export function checkBranchCreate(seg, projectRepos) {
  const args = seg.slice(seg.indexOf('api') + 1);
  let endpoint; let method; const fields = []; let other = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const [flag, inline] = a.startsWith('-') && a.includes('=') && !/^-[a-zA-Z]$/.test(a.split('=')[0]) ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const value = () => (inline !== undefined ? inline : args[++i]);
    if (flag === '-X' || flag === '--method') method = String(value()).toUpperCase();
    else if (flag === '-f' || flag === '--raw-field') fields.push(String(value()));
    else if (flag === '--jq' || flag === '-q') value();
    else if (flag === '--silent') { /* no output */ }
    else if (a.startsWith('-')) other = other || a;
    else if (endpoint === undefined) endpoint = a;
    else other = other || a;
  }
  const m = REF_CREATE_ENDPOINT.exec(endpoint || '');
  if (!m) return undefined;
  if ((method ?? (fields.length ? 'POST' : 'GET')) !== 'POST') return undefined;
  if (!projectRepos.has(m[1].toLowerCase())) return `gh api branch create against ${m[1]} is not allowed (workspace repos only)`;
  if (other) return `gh api branch create: ${other} is not allowed (only -f ref=refs/heads/<name> -f sha=<sha>, -X POST, --jq, --silent)`;
  const byKey = new Map(fields.map((f) => [f.slice(0, f.indexOf('=')), f.slice(f.indexOf('=') + 1)]));
  if (fields.length !== 2 || !byKey.has('ref') || !byKey.has('sha')) return 'gh api branch create takes exactly two fields: -f ref=refs/heads/<name> -f sha=<sha>';
  const ref = byKey.get('ref');
  if (!ref.startsWith('refs/heads/') || !BRANCH_NAME.test(ref.slice('refs/heads/'.length))) return `gh api branch create: ${ref} is not a valid refs/heads/<branch>`;
  if (!/^[0-9a-f]{40}$/i.test(byKey.get('sha'))) return 'gh api branch create: sha must be a full 40-character commit sha';
  return null;
}

/**
 * Decide on one Bash command. ctx: {cwd, projectRepo, projectRepos?:Set<lowercase owner/repo>,
 * improveRepos:Set<lowercase owner/repo>, improveTarget?:lowercase owner/repo, exec}. projectRepos (multi-repo
 * workspaces) wins over projectRepo. improveTarget (selfImprove on) also allows improve/* pushes to a GitHub fork of it.
 * Returns null if allowed, else a reason string.
 */
export function checkCommand(command, ctx) {
  const exec = ctx.exec || defaultExec;
  const projectSet = () => ctx.projectRepos ?? new Set(ctx.projectRepo ? [ctx.projectRepo.toLowerCase()] : []);
  const forkParents = new Map();
  const forkParentOf = (repo) => { // GitHub parent of a fork, lowercase; '' when not a fork or unknown
    if (!forkParents.has(repo)) {
      let parent = '';
      try { parent = String(exec('gh', ['api', `repos/${repo}`, '--jq', '.parent.full_name // ""'])).trim().toLowerCase(); } catch { /* unknown: not allowed */ }
      forkParents.set(repo, parent);
    }
    return forkParents.get(repo);
  };
  const improveAllowed = (repo) => ctx.improveRepos.has(repo)
    || (!!ctx.improveTarget && (repo === ctx.improveTarget || forkParentOf(repo) === ctx.improveTarget));
  const projectLabel = () => [...projectSet()].join(', ') || 'unknown';
  const existsSync = ctx.existsSync || fs.existsSync;
  // `git -C <repo> worktree add <path>` earlier in this command: a push from <path> uses <repo>'s remotes. Only for
  // paths that do not exist yet; an existing directory keeps its own remotes (the add would fail and a `;` chain go on).
  const pendingWorktrees = new Map();
  // `cd <dir>` earlier in this command changes where a later git runs. Segments lose `&&`/`||`/subshell scoping,
  // so a later git may run in ctx.cwd or in any cd target: check every candidate. An unreadable cd target taints them.
  const cdTargets = [];
  let cdUnknown = false;
  for (const raw of segments(command)) {
    // GIT_CONFIG_*, GIT_DIR, ... in the environment can redirect a push after we inspect it
    // (export/env/prefix forms alike; fail closed on any GIT_*= word)
    if (raw.some((a) => /^GIT_\w*=/.test(a))) {
      return 'setting GIT_* environment variables is not allowed during a brief2app run';
    }
    const seg = stripPrefix(raw);
    if (!seg.length) continue;
    if (/[$`]/.test(seg[0])) return `command name "${seg[0]}" comes from a substitution and cannot be checked`;
    const cmd = path.basename(seg[0]);
    if (SHELL_WRAPPERS.has(cmd)) {
      // Normalization only adds refusals: strip quotes/escapes so g\it or "gi"t still reads as git.
      const args = seg.slice(1);
      if (args.some((a) => /(^|[\s;&|(`])(git|gh)(\s|$)/.test(a.replace(/[\\'"]/g, '')))) {
        return `running git/gh through "${cmd}" is not allowed during a brief2app run`;
      }
      // sh -c '<cmd>' / eval <cmd>: the inner command gets the same checks.
      const ci = args.findIndex((a) => /^-\w*c\w*$/.test(a));
      const inner = cmd === 'eval' ? args.join(' ') : ci >= 0 ? args[ci + 1] : null;
      if (inner && (ctx.depth || 0) < 3) {
        const r = checkCommand(inner, { ...ctx, depth: (ctx.depth || 0) + 1 });
        if (r) return r;
      }
    }
    if (cmd === 'cd' || cmd === 'pushd') {
      const target = seg[1];
      if (seg.length !== 2 || !target || /[$`~]/.test(target) || target === '-' || target.startsWith(LITERAL)) cdUnknown = true;
      else for (const base of [ctx.cwd, ...cdTargets]) cdTargets.push(path.resolve(base, target));
    }
    if (cmd === 'hub') return 'hub is not allowed during a brief2app run; use gh';
    if (cmd === 'curl' && seg.some((a) => /api\.github\.com/.test(a))) return 'direct GitHub API calls with curl are not allowed; use the allowed gh commands';

    if (cmd === 'git') {
      const g = parseGit(seg);
      if (g.unsafe) return g.unsafe;
      if (!g.sub) return 'bare git invocation is not allowed';
      if (g.sub === 'worktree') {
        const wt = worktreeAddPath(g.args);
        const repoDir = g.cwdOverride ? path.resolve(ctx.cwd, g.cwdOverride) : ctx.cwd;
        if (wt) {
          const wtPath = path.resolve(repoDir, wt);
          if (!existsSync(wtPath)) pendingWorktrees.set(wtPath, repoDir);
        }
      }
      if (g.sub === 'push') {
        const p = pushDestinations(g.args);
        if (p.error) return p.error;
        if (g.globals.some((a) => /^--(git-dir|work-tree|namespace)/.test(a))) return 'git push with --git-dir/--work-tree/--namespace is not allowed';
        if (cdUnknown && !(g.cwdOverride && path.isAbsolute(g.cwdOverride))) {
          return 'git push after a cd whose target cannot be checked is not allowed; push with git -C <absolute worktree path> push origin <branch>';
        }
        const r = pushReposAcross(p.remote, g.cwdOverride, [ctx.cwd, ...cdTargets], pendingWorktrees, exec, existsSync);
        const { repos } = r;
        const missingDir = r.missingDir
          ? ` (${r.missingDir} does not exist when the command is checked; create it in an earlier command, then push)` : '';
        for (const d of p.dests) {
          if (PROTECTED_BRANCHES.has(d)) return `git push to protected branch "${d}" is not allowed`;
          if (d.startsWith('b2a/')) {
            const project = projectSet();
            if (!project.size || !repos || repos.some((r) => !project.has(r))) return `b2a/* branches may only be pushed to the generated project's remote (${projectLabel()}), not ${repos?.join(', ') || `unidentified remote "${p.remote}"`}${missingDir}`;
            continue;
          }
          if (d.startsWith('improve/')) {
            if (!repos || repos.some((r) => !improveAllowed(r))) return `improve/* branches may only be pushed to the improvement target or your fork (${[...ctx.improveRepos].join(', ') || 'none resolved'})${missingDir}`;
            continue;
          }
          return `git push to "${d}" is not allowed; only b2a/* and improve/* branches may be pushed`;
        }
        continue;
      }
      if (g.sub === 'branch' && g.args.some((a) => /^(-D|-d|--delete)$/.test(a))) {
        return 'deleting branches with git branch -D is not allowed';
      }
      if (g.sub === 'pull') {
        // Fast-forward only, as an allowlist: Git accepts abbreviated options (--upload-pa), attached values (-sours)
        // and options that swallow the next word (--server-option --ff-only), so a denylist cannot be complete.
        // Allowed: git pull --ff-only [-q|--quiet|-v|--verbose] [<remote> [<branch>...]], with plain names only.
        const reason = checkPull(g);
        if (reason) return reason;
        continue;
      }
      if (g.sub === 'remote') {
        const rest = g.args.filter((a) => a !== '-v' && a !== '--verbose');
        if (rest.length === 0 || GIT_REMOTE_READONLY.has(rest[0])) continue;
        return `git remote ${rest[0]} is not allowed during a brief2app run (read-only: git remote, -v, get-url, show)`;
      }
      if (g.sub === 'stash') {
        const action = g.args[0];
        if (action === undefined || action.startsWith('-') || GIT_STASH_ALLOWED.has(action)) continue;
        return `git stash ${action} is not allowed during a brief2app run (allowed: git stash [push|pop|apply|list|show])`;
      }
      if (!GIT_ALLOWED.has(g.sub)) return `git ${g.sub} is not allowed during a brief2app run`;
      continue;
    }

    if (cmd === 'gh') {
      const sub = seg.slice(1).filter((a) => !a.startsWith('-'));
      const [group, action] = sub;
      const repoFlag = flagValue(seg, ['--repo', '-R']);
      if (group === 'auth' && action === 'status') continue;
      if (group === 'auth' && action === 'token') return 'gh auth token would print the credential; not allowed';
      if (group === 'repo' && action === 'fork') {
        if (seg.includes('--clone') && !seg.includes('--clone=false')) return 'gh repo fork must use --clone=false';
        continue;
      }
      if (group === 'repo' && action === 'view') continue; // read-only
      if (group === 'pr' && (action === 'create' || action === 'view' || action === 'list' || action === 'checks')) {
        const allowedRepos = new Set([...projectSet(), ...ctx.improveRepos, ctx.improveTarget].filter(Boolean).map((r) => r.toLowerCase()));
        if (repoFlag && !allowedRepos.has(parseRepo(repoFlag)?.toLowerCase())) return `gh pr ${action} against ${repoFlag} is not allowed`;
        continue;
      }
      if (group === 'run' && (action === 'view' || action === 'list')) {
        // Read-only CI inspection (status, failed-step logs) on the workspace repos, so agents can diagnose a red check.
        if (!repoFlag) return `gh run ${action} needs an explicit --repo <owner/name> during a brief2app run`;
        if (!projectSet().has(parseRepo(repoFlag)?.toLowerCase())) return `gh run ${action} against ${repoFlag} is not allowed`;
        continue;
      }
      if (group === 'run' && action === 'rerun') {
        // Re-running a workflow run on a workspace repo only repeats what CI already ran for that commit (e.g. rebuild
        // an image after a secret changed). Named run id or --job, explicit --repo, allowlisted flags only.
        if (!repoFlag) return 'gh run rerun needs an explicit --repo <owner/name> during a brief2app run';
        if (!projectSet().has(parseRepo(repoFlag)?.toLowerCase())) return `gh run rerun against ${repoFlag} is not allowed`;
        const rest = seg.slice(seg.indexOf('rerun') + 1);
        const positional = [];
        let job = false;
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i];
          if (a === '--repo' || a === '-R') { i++; continue; }
          if (/^(--repo|-R)=/.test(a)) continue;
          if (a === '--job' || a === '-j') { if (!/^\d+$/.test(rest[i + 1] || '')) return 'gh run rerun --job takes a numeric job id'; job = true; i++; continue; }
          if (/^--job=\d+$/.test(a)) { job = true; continue; }
          if (a === '--failed') continue;
          if (a.startsWith('-')) return `gh run rerun option ${a} is not allowed`;
          positional.push(a);
        }
        if (positional.some((a) => !/^\d+$/.test(a))) return 'gh run rerun takes a numeric run id';
        if (job ? positional.length > 1 : positional.length !== 1) return 'gh run rerun takes exactly one run id (or --job <id>)';
        continue;
      }
      if (group === 'pr' && (action === 'comment' || action === 'edit')) {
        // A conversation comment (same as the allowed gh api issues/<n>/comments POST) or a corrected title/body on a
        // workspace repo PR, e.g. to fix a cross-reference or note a commit added to an open PR. Explicit --repo, one PR,
        // allowlisted flags only: no labels, reviewers, base-branch or milestone changes, no --edit-last/--web.
        if (!repoFlag) return `gh pr ${action} needs an explicit --repo <owner/name> during a brief2app run`;
        if (!projectSet().has(parseRepo(repoFlag)?.toLowerCase())) return `gh pr ${action} against ${repoFlag} is not allowed`;
        if (seg.slice(1, seg.indexOf(action)).some((a) => a.startsWith('-'))) return `gh pr ${action}: put options after the PR, not before the subcommand`;
        const valueFlags = action === 'comment' ? ['--body', '-b', '--body-file', '-F'] : ['--body', '-b', '--body-file', '-F', '--title', '-t'];
        const rest = seg.slice(seg.indexOf(action) + 1);
        const positional = [];
        let content = false;
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i];
          const flag = a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
          if (flag === '--repo' || flag === '-R') { if (flag === a) i++; continue; }
          if (valueFlags.includes(flag)) { content = true; if (flag === a) i++; continue; }
          if (a.startsWith('-')) return `gh pr ${action} option ${a} is not allowed`;
          positional.push(a);
        }
        if (positional.length !== 1) return `gh pr ${action} takes exactly one PR number, URL or branch`;
        if (!content) return `gh pr ${action} needs ${action === 'comment' ? '--body or --body-file' : '--body, --body-file or --title'} (no editor during a run)`;
        continue;
      }
      if (group === 'pr' && action === 'close') {
        // Closing is reversible (gh pr reopen) and only on the generated project's own repos, named explicitly.
        // Allowlisted flags only: --delete-branch would delete a remote branch, which pushes may not do either.
        if (!repoFlag) return 'gh pr close needs an explicit --repo <owner/name> during a brief2app run';
        if (!projectSet().has(parseRepo(repoFlag)?.toLowerCase())) return `gh pr close against ${repoFlag} is not allowed`;
        const rest = seg.slice(seg.indexOf('close') + 1);
        if (seg.slice(1, seg.indexOf('close')).some((a) => a.startsWith('-'))) return 'gh pr close: put options after the PR, not before the subcommand';
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i];
          if (a === '--repo' || a === '-R' || a === '--comment' || a === '-c') { i++; continue; }
          if (/^(--repo|-R|--comment|-c)=/.test(a)) continue;
          if (a.startsWith('-')) return `gh pr close option ${a} is not allowed`;
        }
        if (rest.filter((a, i) => !a.startsWith('-') && !/^(--repo|-R|--comment|-c)$/.test(rest[i - 1] || '')).length !== 1) return 'gh pr close takes exactly one PR number, URL or branch';
        continue;
      }
      if (group === 'api') {
        const comment = checkCommentPost(seg, projectSet());
        if (comment === null) continue;
        if (comment) return comment;
        const branch = checkBranchCreate(seg, projectSet());
        if (branch === null) continue;
        if (branch) return branch;
        const method = (flagValue(seg, ['-X', '--method']) || 'GET').toUpperCase();
        if (method !== 'GET') return `gh api with method ${method} is not allowed`;
        if (seg.some((a) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(a))) return 'gh api with fields/input (implicit POST) is not allowed';
        if (seg.some((a) => /^(graphql)$/.test(a))) return 'gh api graphql is not allowed';
        continue;
      }
      return `gh ${[group, action].filter(Boolean).join(' ')} is not allowed during a brief2app run`;
    }
  }
  return null;
}

/** Lowercase owner/repo of the self-improvement target when selfImprove.mode is on, else ''. */
export function improveTargetOf(runDir) {
  const eff = readJsonSafe(path.join(runDir, 'effective-config.json'));
  const si = eff?.config?.selfImprove;
  if (!si || (si.mode ?? 'on') !== 'on') return '';
  try { return resolveTarget({ orgTarget: si.target }).repo?.toLowerCase() || ''; } catch { return ''; }
}

export function decide(input, { env = process.env, exec = defaultExec } = {}) {
  if (input.tool_name !== 'Bash') return allow();
  const projectRoot = projectRootOf(input, env);
  const run = activeRun(projectRoot);
  if (!run || !run.dir) return allow();
  // no text prefilter: quoting (g\it, gi""t) and substitutions hide the command name from a regex
  const command = String(input.tool_input?.command || '');
  const improve = readJsonSafe(path.join(run.dir, 'improve.json')) || {};
  let projectRepos;
  const ctx = {
    cwd: path.resolve(input.cwd || projectRoot),
    improveRepos: new Set([improve.target, improve.fork].filter(Boolean).map((r) => r.toLowerCase())),
    // Before the G5 flow writes improve.json, selfImprove.mode on still lets improve/* go to the target or a fork of it.
    get improveTarget() { return improveTargetOf(run.dir); },
    exec,
    get projectRepos() { // resolved only when a push or gh pr needs it: the root's origin, or each child repo's in a multi-repo workspace
      if (projectRepos === undefined) projectRepos = resolveProjectRepos(projectRoot, exec);
      return projectRepos;
    },
  };
  const reason = checkCommand(command, ctx);
  if (!reason) return allow();
  hookLog(run, { role: 'git-guard', tool: 'Bash', decision: 'deny', reason });
  return deny(reason);
}

if (isMain(import.meta.url)) runHook((input) => decide(input), { failClosed: true });
