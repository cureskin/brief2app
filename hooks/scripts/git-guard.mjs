#!/usr/bin/env node
// PreToolUse (Bash) guard: restrict git/gh during a brief2app run.
// Local git is allowed (human decision 2026-12-06, "All local, guard pushes") except a denylist: the shared object
// store and repo repair, other ways to publish commits than a checked `git push`, credential helpers, and anything
// that could redirect a push (remote and config writes, --config-env, GIT_* env, and `-c` inside the run's repos and
// worktrees; human decision 2026-12-28). Pushes go only to the generated project's own repo (b2a/* branches) and the
// resolved self-improvement target or the user's fork (improve/* branches). Fails closed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runHook, isMain, projectRootOf, activeRun, readJsonSafe, allow, deny, hookLog } from './_hook.mjs';
import { segments, stripPrefix, SHELL_WRAPPERS, LITERAL, LOOP_WORDS, BRACE } from './shell-parse.mjs';
import { parseRepo, resolveTarget } from '../../lib/improve-target.mjs';
import { PR_LABEL, hasPrLabel, labelCreateCommand, ensurePrLabel } from '../../lib/pr-label.mjs';
import { APPROVAL_LABEL } from '../../lib/proof.mjs';

const SHARED_STORE = 'another developer\'s in-flight work lives in the shared .git';
const OTHER_PUBLISH = 'it would publish commits or refs outside git push, which is the only checked way to publish';
/** Denied git subcommands, with the reason. Everything else that runs locally is allowed. */
export const GIT_DENIED = new Map([
  ...['gc', 'prune', 'prune-packed', 'repack', 'maintenance', 'pack-refs', 'scalar', 'fsck', 'fsck-objects']
    .map((s) => [s, `object store maintenance and repair (${SHARED_STORE})`]),
  ...['update-ref', 'replace', 'filter-branch', 'filter-repo'].map((s) => [s, `rewriting shared refs or history (${SHARED_STORE})`]),
  ...['send-pack', 'http-push', 'svn', 'p4', 'cvsexportcommit', 'cvsserver', 'daemon', 'http-backend', 'instaweb', 'send-email', 'imap-send', 'for-each-repo']
    .map((s) => [s, OTHER_PUBLISH]),
]);
/** Denied actions of otherwise allowed subcommands (first non-option argument). */
const GIT_DENIED_ACTIONS = {
  reflog: { expire: SHARED_STORE, delete: SHARED_STORE },
  worktree: { prune: SHARED_STORE, repair: SHARED_STORE },
  subtree: { push: OTHER_PUBLISH },
  lfs: { push: OTHER_PUBLISH },
};
/** Git builtins (git 2.4x). An unknown name may be an alias from an existing global config, so it is resolved first. */
const GIT_BUILTINS = new Set(`add am annotate apply archive bisect blame branch bugreport bundle cat-file check-attr check-ignore
  check-mailmap check-ref-format checkout checkout-index cherry cherry-pick clean clone column commit commit-graph commit-tree
  config count-objects credential describe diagnose diff diff-files diff-index diff-tree difftool fast-export fast-import fetch
  fetch-pack fmt-merge-msg for-each-ref format-patch get-tar-commit-id grep hash-object help hook index-pack init init-db
  interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit merge merge-base merge-file merge-index merge-one-file
  merge-tree mergetool mktag mktree multi-pack-index mv name-rev notes pack-objects pack-redundant patch-id pull push
  quiltimport range-diff read-tree rebase receive-pack reflog remote request-pull rerere reset restore rev-list rev-parse revert
  rm shortlog show show-branch show-index show-ref sparse-checkout stage stash status stripspace submodule subtree switch
  symbolic-ref tag unpack-file unpack-objects update-index update-server-info upload-archive upload-pack var verify-commit
  verify-pack verify-tag version whatchanged worktree write-tree`.split(/\s+/));
/** Options whose value git runs as a command: the command gets the same checks as `sh -c`. */
const GIT_EXEC_OPTIONS = {
  rebase: { short: 'x', long: ['exec'] },
  grep: { short: 'O', long: ['open-files-in-pager'] },
  difftool: { short: 'x', long: ['extcmd'] },
  clone: { short: 'u', long: ['upload-pack'] },
  fetch: { long: ['upload-pack'] },
  pull: { long: ['upload-pack'] },
  'ls-remote': { long: ['upload-pack'] },
  archive: { long: ['exec'] },
};
const GIT_GLOBAL_OPTS_WITH_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const PUSH_FORBIDDEN_FLAGS = /^(-f|--force|--force-with-lease.*|--force-if-includes|--mirror|--all|--tags|--delete|-d|--prune|-o|--push-option.*|--follow-tags|--repo.*|--receive-pack.*|--exec.*)$/;
const PROTECTED_BRANCHES = new Set(['main', 'master', 'develop', 'trunk', 'release', 'production', 'prod', 'staging']);

/** Parse `git [global opts] <sub> args...` */
export function parseGit(seg) {
  let i = 1;
  let cwdOverride = null;
  const cwds = []; // every -C, in order: git applies them one after another
  const configs = []; // every -c <key>=<value>, checked by checkGitConfigOption
  while (i < seg.length && seg[i].startsWith('-')) {
    // --config-env sets config from an env var we cannot see: reject outright
    if (/^--config-env(=|$)/.test(seg[i])) return { sub: null, args: [], cwdOverride, unsafe: 'git --config-env is not allowed' };
    if (GIT_GLOBAL_OPTS_WITH_ARG.has(seg[i])) {
      if (seg[i] === '-C') { cwdOverride = seg[i + 1]; cwds.push(seg[i + 1]); }
      if (seg[i] === '-c') {
        if (seg[i + 1] === undefined) return { sub: null, args: [], cwdOverride, unsafe: 'git -c  is not allowed during a brief2app run (config could redirect a push)' };
        configs.push(seg[i + 1]);
      }
      i += 2;
    } else i += 1;
  }
  return { sub: seg[i], args: seg.slice(i + 1), cwdOverride, cwds, configs, globals: seg.slice(1, i) };
}

const insideDir = (dir, root) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const realOr = (p, fallback) => { try { return fs.realpathSync(p); } catch { return fallback; } };

/**
 * Where a `git -c` may run (human decision 2026-12-28): any -c can redirect a push (url.*, remote.*, include.*) or run
 * a command, so it is refused inside the run's repos and worktrees, and allowed in other directories (a throwaway repo
 * under /tmp). The run's repos and worktrees are the project root (the generated repo, or each repo of a multi-repo
 * workspace, and their worktrees under <workspace>/.worktrees) plus any worktree elsewhere whose shared .git lives
 * under the project root. Fails closed: an unknown target directory is refused. Everywhere refused: -c on a push (the
 * push checks read the remotes without that config), with --git-dir/--work-tree/--namespace, alias.* keys (the guard
 * does not expand aliases), and values that run git or gh.
 * opts: {bases: directories the command may run in (cwd plus earlier cd targets), cdUnknown, chdirLauncher,
 * projectRoot, exec, existsSync}. Returns null when allowed, else the reason.
 */
export function checkGitConfigOption(g, { bases, cdUnknown, chdirLauncher, projectRoot, exec, existsSync = fs.existsSync }) {
  const first = g.configs[0];
  const refuse = (why) => `git -c ${first} is not allowed ${why}`;
  if (g.sub === 'push') return refuse('on a push during a brief2app run (config could redirect a push)');
  if (g.globals.some((a) => /^--(git-dir|work-tree|namespace)/.test(a))) return refuse('with --git-dir/--work-tree/--namespace during a brief2app run (config could redirect a push)');
  for (const c of g.configs) {
    if (/^alias\./i.test(c)) return `git -c ${c} is not allowed during a brief2app run: aliases are not expanded by the guard; run the git command it stands for`;
    if (/(^|[\s;&|(`/=!])(git|gh)([\s-]|$)/.test(c.replace(/[\\'"]/g, ''))) return `running git/gh through "git -c ${c}" is not allowed during a brief2app run; run it as its own command`;
  }
  const scope = "inside the run's repos and worktrees (config could redirect a push)";
  if (!projectRoot) return refuse(`during a brief2app run: the run's project directory is unknown (${scope})`);
  if (chdirLauncher) return refuse(`after a launcher that changes directory (env -C, sudo -D): the target directory cannot be checked (${scope})`);
  if (g.cwds.some((c) => !c || /[$`~]/.test(c) || c.startsWith(LITERAL))) return refuse(`with a git -C directory that cannot be checked (${scope})`);
  const absoluteC = g.cwds.some((c) => path.isAbsolute(c));
  if (cdUnknown && !absoluteC) return refuse(`after a cd whose target cannot be checked (${scope}); use git -C <absolute path>`);
  const starts = absoluteC ? [bases[0] || '/'] : bases;
  if (!starts.length || starts.some((b) => !b)) return refuse(`during a brief2app run: the working directory is unknown (${scope})`);
  const root = realOr(projectRoot, path.resolve(projectRoot));
  for (const dir of new Set(starts.map((b) => path.resolve(b, ...g.cwds)))) {
    if (insideDir(dir, path.resolve(projectRoot)) || insideDir(dir, root)) return refuse(`${scope}; ${dir} is one of them (a scratch repo elsewhere is fine: git -C <absolute path> -c ...)`);
    if (!existsSync(dir)) return refuse(`${scope}; ${dir} does not exist when the command is checked, so it cannot be checked (create it in an earlier command)`);
    if (insideDir(realOr(dir, dir), root)) return refuse(`${scope}; ${dir} links into them`);
    let common;
    try {
      common = String(exec('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
    } catch (e) {
      if (e?.status === 128) continue; // not a git repository: outside the run's repos
      return refuse(`${scope}; could not tell whether ${dir} is one of them`);
    }
    if (!common) return refuse(`${scope}; could not tell whether ${dir} is one of them`);
    if (insideDir(realOr(common, path.resolve(dir, common)), root)) return refuse(`${scope}; ${dir} is a worktree of a run repo`);
  }
  return null;
}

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

const GIT_REMOTE_READONLY = new Set(['get-url', 'show']);
const CONFIG_READ_ACTIONS = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--get-color', '--get-colorbool', '--list', '-l']);
const CONFIG_VALUE_OPTS = new Set(['--type', '--default', '--file', '-f', '--blob', '--value', '--url']);
const CONFIG_READ_OPTS = /^(--global|--system|--local|--worktree|--show-origin|--show-scope|--name-only|-z|--null|--includes|--no-includes|--bool|--int|--bool-or-int|--path|--expiry-date|--fixed-value|--all|--regexp|--show-names|(--type|--default|--file|--blob|--value|--url)=.*)$/;

/**
 * null if `git config <args>` only reads config, else the reason it is denied. An allowlist of options, because git
 * accepts abbreviated long options (--unse, --rep): a read needs --get*, --list/-l, or the `get`/`list` subcommand.
 */
export function checkConfigRead(args) {
  const why = 'config writes could redirect a push; reads: git config --get/--get-all/--get-regexp/--list or git config get/list';
  let read = false;
  let positional = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (CONFIG_READ_ACTIONS.has(a)) read = true;
    else if (CONFIG_VALUE_OPTS.has(a)) i++;
    else if (CONFIG_READ_OPTS.test(a)) { /* read modifier */ }
    else if (a.startsWith('-')) return `git config ${a} is not allowed during a brief2app run (${why})`;
    else if (positional++ === 0 && !read && (a === 'get' || a === 'list')) read = true;
  }
  return read ? null : `git config ${args.join(' ')} is a write or ambiguous and not allowed during a brief2app run (${why})`;
}

/** Commands a local git subcommand would run through a shell (rebase --exec, submodule foreach, bisect run, ...). */
export function gitExecCommands(sub, args) {
  const action = args.find((a) => !a.startsWith('-'));
  if (sub === 'submodule' && action === 'foreach') return [args.slice(args.indexOf('foreach') + 1).filter((a) => !/^(--recursive|-q|--quiet)$/.test(a)).join(' ')];
  if (sub === 'bisect' && action === 'run') return [args.slice(args.indexOf('run') + 1).join(' ')];
  const spec = GIT_EXEC_OPTIONS[sub];
  if (!spec) return [];
  const cmds = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a.startsWith('--')) {
      const [name, inline] = a.includes('=') ? [a.slice(2, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a.slice(2), undefined];
      // git accepts unambiguous abbreviations of long options (--exe for --exec)
      if (name.length >= 3 && spec.long.some((l) => l.startsWith(name))) cmds.push(inline ?? args[++i] ?? '');
    } else if (spec.short && /^-[a-zA-Z]/.test(a) && a.slice(1).includes(spec.short)) {
      // bundled short options (-ix cmd, -xcmd): the value follows the letter or is the next word
      const rest = a.slice(a.indexOf(spec.short, 1) + 1);
      if (rest) cmds.push(rest);
      else if (sub !== 'grep') cmds.push(args[++i] ?? ''); // grep -O alone uses the default pager
    }
  }
  return cmds;
}

/** True when `name` is an alias in the git config (an existing global or system config may define one). */
function isGitAlias(name, dir, exec) {
  try {
    return exec('git', ['-C', dir, 'config', '--get', `alias.${name}`]) !== '';
  } catch (e) {
    return e?.status !== 1; // exit 1: no such key; anything else (git missing, timeout): cannot tell, fail closed
  }
}

/** null if a non-push git subcommand may run, else the reason it is denied. */
export function checkGitLocal(g, dir, exec) {
  const action = g.args.find((a) => !a.startsWith('-'));
  if (GIT_DENIED.has(g.sub)) return `git ${g.sub} is not allowed during a brief2app run: ${GIT_DENIED.get(g.sub)}`;
  if (/^remote-/.test(g.sub)) return `git ${g.sub} is not allowed during a brief2app run: ${OTHER_PUBLISH}`;
  if (/^credential/.test(g.sub)) return `git ${g.sub} is not allowed during a brief2app run: it would print stored credentials`;
  const deniedAction = GIT_DENIED_ACTIONS[g.sub]?.[action];
  if (deniedAction) return `git ${g.sub} ${action} is not allowed during a brief2app run: ${deniedAction}`;
  if (g.sub === 'remote') {
    const rest = g.args.filter((a) => a !== '-v' && a !== '--verbose');
    if (rest.length === 0 || GIT_REMOTE_READONLY.has(rest[0])) return null;
    return `git remote ${rest[0]} is not allowed during a brief2app run (it could redirect a push; read-only: git remote, -v, get-url, show)`;
  }
  if (g.sub === 'config') return checkConfigRead(g.args);
  // A builtin always wins over an alias; any other name may be an alias that expands to push or a shell command.
  if (!GIT_BUILTINS.has(g.sub) && isGitAlias(g.sub, dir, exec)) {
    return `git ${g.sub} is a git alias, and aliases are not expanded by the guard; run the git command it stands for`;
  }
  return null;
}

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
const COMMENT_ALLOWED = '(one -f body, optional -X POST, --jq, --silent';
const REVIEW_REPLY_SHAPE = 'review reply: use exactly gh api repos/<owner>/<repo>/pulls/<n>/comments/<id>/replies -f body="..."';
const PR_COMMENT_SHAPE = 'PR comment: use exactly gh api repos/<owner>/<repo>/issues/<n>/comments -f body="..."';
const commentShape = (reply, got) => `${reply ? REVIEW_REPLY_SHAPE : PR_COMMENT_SHAPE} ${COMMENT_ALLOWED}; got ${got})`;
/** A word that names a PR comments path in any form: pulls/<n>/comments, issues/<n>/comments, pulls/comments/<id>/replies. */
const COMMENT_PATH = /(^|\/)(pulls|issues)\/[^/\s]+\/comments(\/|$|\?)|(^|\/)pulls\/comments\/[^/\s]+\/replies(\/|$|\?)/;

/**
 * `gh api` POST that replies to a review comment or adds a PR conversation comment on a workspace repo.
 * Returns undefined when the command is not a comment endpoint (normal gh api rules apply), null when allowed,
 * else the reason it is denied. Allowed: one `-f|--raw-field body=...` field, optional -X/--method POST, --jq/-q,
 * --silent; nothing that reads files (-F, --field, --input), sets headers or changes the host. A POST-like call
 * (explicit -X POST or any field flag) to a comment endpoint gets a reason that names the allowed shape and the
 * offending flag, so a denial is not read as "replies are banned". That holds for every POST-like call whose words
 * name a PR comments path anywhere (after an unknown flag that swallowed the endpoint, an attached `-fbody=` or
 * `-XPOST`, `pulls/comments/<id>/replies`): never the generic implicit-POST denial (a developer read that as "no
 * thread replies" and skipped them, 2026-12-28). Only the message differs: every such call stays denied.
 * `improve` ({ repos: Set<lowercase owner/repo>, isImprovePr(repo, n) }) adds one exception to the workspace-only rule:
 * a review reply (never an issue comment) on a PR of the improvement target or fork whose head branch is improve/*,
 * so the developer of a plugin improvement PR can answer its review threads (2026-12-31).
 */
export function checkCommentPost(seg, projectRepos, improve = null) {
  const args = seg.slice(seg.indexOf('api') + 1);
  let endpoint; let method; const fields = []; let other = null; let implicitPost = false; const words = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const [flag, inline] = a.startsWith('-') && a.includes('=') && !/^-[a-zA-Z]$/.test(a.split('=')[0]) ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const value = () => (inline !== undefined ? inline : args[++i]);
    if (flag === '-X' || flag === '--method') method = String(value()).toUpperCase();
    else if (flag === '-f' || flag === '--raw-field') fields.push(String(value()));
    else if (flag === '-F' || flag === '--field' || flag === '--input') { implicitPost = true; other = other || flag; value(); }
    else if (flag === '--jq' || flag === '-q') value();
    else if (flag === '--silent') { /* no output */ }
    else if (a.startsWith('-')) other = other || flag;
    else if (endpoint === undefined) { endpoint = a; words.push(a); }
    else { other = other || `extra argument ${a}`; words.push(a); }
  }
  const m = COMMENT_ENDPOINT.exec(endpoint || '');
  const fieldLike = fields.length || implicitPost || args.some((a) => GH_API_FIELD.test(a));
  const posting = (method ?? ghApiMethod(seg) ?? (fieldLike ? 'POST' : 'GET')) === 'POST';
  if (!m) {
    const target = posting ? words.find((w) => COMMENT_PATH.test(w)) : undefined;
    if (target === undefined) return undefined;
    const reply = /(^|\/)pulls\//.test(target);
    const literal = COMMENT_ENDPOINT.exec(target);
    if (literal) {
      // The endpoint itself is right, but a flag before it took it for its value or it came second.
      if (!projectRepos.has(literal[1].toLowerCase())) return `gh api comment POST against ${literal[1]} is not allowed (workspace repos only)`;
      return `gh api comment POST: ${commentShape(literal[2].startsWith('pulls/'), other || `endpoint not first: ${target}`)}`;
    }
    return `gh api comment POST needs a literal endpoint with numbers and no shell variables, as one command. ${commentShape(reply, `endpoint ${target}`)}`;
  }
  if (!posting) return undefined;
  const reply = m[2].startsWith('pulls/');
  const repo = m[1].toLowerCase();
  const improveReply = reply && !projectRepos.has(repo) && !!improve && improve.repos.has(repo) && improve.isImprovePr(repo, Number(/^pulls\/(\d+)\//.exec(m[2])[1]));
  if (!projectRepos.has(repo) && !improveReply) return `gh api comment POST against ${m[1]} is not allowed (workspace repos only${reply && improve?.repos.has(repo) ? '; on the improvement target only review replies on improve/* PRs' : ''})`;
  if (other) return `gh api comment POST: ${commentShape(reply, other)}`;
  if (fields.length !== 1) return `gh api comment POST: ${commentShape(reply, `${fields.length} fields`)}`;
  if (!fields[0].startsWith('body=')) return `gh api comment POST: ${commentShape(reply, `-f ${fields[0].split('=')[0]}=...`)}`;
  return null;
}

/** Whether PR <n> of <repo> has an improve/* head branch, read with a read-only `gh pr view`; unknown counts as no. */
function isImprovePr(exec, repo, n) {
  try { return String(exec('gh', ['pr', 'view', String(n), '--repo', repo, '--json', 'headRefName', '--jq', '.headRefName'])).trim().startsWith('improve/'); } catch { return false; }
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

/** gh commands the guard allows that only read; every other allowed gh command writes to GitHub. */
const GH_READS = new Set(['auth status', 'repo view', 'pr view', 'pr list', 'pr checks', 'pr-artifact list', 'pr-artifact view', 'label list', 'run view', 'run list']);
/** A word the shell expands: a variable, a command substitution (SUBST marker), a backquote or a brace expansion (BRACE marker). */
const SHELL_EXPANSION = new RegExp(`[$\`${BRACE}]`);

const BRACE_REASON = (what) => `${what} with a brace expansion ({a,b} or {1..3}) cannot be checked: bash splits it into several words after the check; write each word literally`;
/** git subcommands whose words can reach a remote or move refs: a brace expansion in them is refused. */
const GIT_BRACE_REFUSED = new Set(['push', 'fetch', 'pull', 'worktree']);
/** `git branch` options that delete, move, copy, force or re-point a branch. */
const GIT_BRANCH_WRITE = /^(-[a-zA-Z]*[dDmMcCf]|--(delete|move|copy|force|set-upstream-to|track|unset-upstream)(=|$))/;

/**
 * Brace expansion in a git command (human decision 2026-12-28): bash turns an unquoted `{a,b}` or `{1..3}` into several
 * words after the check, so `git push origin b2a/{x,main}` would push main. Refused where it can reach outside the
 * machine or a protected branch: in the global options or the subcommand word, and in the words of push, fetch, pull,
 * worktree and a branch delete/move/copy/force. Local, harmless uses (`git add src/{a,b}.ts`, `git diff`, `git log`)
 * stay allowed. Returns the reason, or null.
 */
export function gitBraceReason(seg) {
  const has = (a) => String(a).includes(BRACE);
  if (!seg.some(has)) return null;
  const g = parseGit(seg);
  if ((g.globals || []).some(has) || (g.sub !== undefined && has(g.sub))) return BRACE_REASON('git');
  const args = g.args || [];
  if (!args.some(has)) return null;
  if (GIT_BRACE_REFUSED.has(g.sub)) return BRACE_REASON(`git ${g.sub}`);
  if (g.sub === 'branch' && args.some((a) => GIT_BRANCH_WRITE.test(a))) return BRACE_REASON('git branch');
  return null;
}

/** gh's repo placeholders, filled from the current directory's repo in a `gh api` endpoint and in -F values. */
const GH_PLACEHOLDER = /\{(owner|repo|branch)\}/;

/** A `gh api` field or input flag in any form (-f k=v, -fk=v, -if k=v, --field=k=v, --input f): gh then sends a POST. */
const GH_API_FIELD = /^(--field|--raw-field|--input)(=|$)|^-[a-zA-Z]*[fF]/;

/** Explicit HTTP method of a `gh api` call in any form (-X POST, -XPOST, -iXPOST, --method POST, --method=POST), uppercase, else undefined. */
export function ghApiMethod(seg) {
  const args = seg.slice(seg.indexOf('api') + 1);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--method') return String(args[i + 1] ?? '').toUpperCase();
    if (a.startsWith('--method=')) return a.slice('--method='.length).toUpperCase();
    const m = /^-[a-zA-Z]*X(.*)$/.exec(a);
    if (m) return String(m[1] ? m[1].replace(/^=/, '') : args[i + 1] ?? '').toUpperCase();
  }
  return undefined;
}

/** True when a `gh api` call writes: a method other than GET, or any field/input flag. */
const ghApiWrites = (seg) => (ghApiMethod(seg) ?? 'GET') !== 'GET' || seg.slice(seg.indexOf('api') + 1).some((a) => GH_API_FIELD.test(a));

/** The one gh extension a run may install (ADR-033): GitHub's own pull request artifacts extension. */
const PR_ARTIFACT_EXTENSION = 'github/gh-pr-artifact';
const PR_ARTIFACT_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/\d+(?:\/artifacts\/\d+)?\/?$/;
const PR_ARTIFACT_FLAGS = {
  publish: ['--name', '--body-file', '--body', '--attach', '--commit', '--type', '--repo', '-R'],
  list: ['--repo', '-R', '--json', '--jq', '--template', '--commit', '--limit', '--type'],
  view: ['--repo', '-R', '--json', '--jq', '--template', '--version'],
};

/** `gh extension ...`: only `gh extension install github/gh-pr-artifact`, with no flag (no --force, --pin or other source). */
export function checkExtension(seg) {
  if (seg.length === 4 && seg[1] === 'extension' && seg[2] === 'install' && seg[3] === PR_ARTIFACT_EXTENSION) return null;
  return `gh ${seg.slice(1).filter((a) => !a.startsWith('-')).slice(0, 2).join(' ')} is not allowed during a brief2app run; the one extension a run installs is: gh extension install ${PR_ARTIFACT_EXTENSION}`;
}

/**
 * `gh pr-artifact publish|list|view` (ADR-033): publish a PR's verification report and read the artifact list. The PR is
 * a number with `--repo`, or a github.com PR (artifact) URL, on one of the run's repos or the improvement target; a
 * stdin body (`--body-file -`), `--web`, and every other subcommand (`edit`, `delete`, `skill`) are refused, so an
 * artifact can be created or updated and nothing is deleted. Returns the reason, or null.
 */
export function checkPrArtifact(seg, action, allowedRepos) {
  const label = `gh pr-artifact ${action ?? ''}`.trim();
  if (!PR_ARTIFACT_FLAGS[action]) return `${label} is not allowed during a brief2app run; only publish, list and view`;
  const at = seg.indexOf(action);
  if (seg.slice(1, at).some((a) => a.startsWith('-'))) return `${label}: put options after the subcommand`;
  const rest = seg.slice(at + 1);
  const positional = [];
  const repos = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const flag = a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    if (PR_ARTIFACT_FLAGS[action].includes(flag)) {
      const value = flag === a ? rest[++i] : a.slice(flag.length + 1);
      if (value === undefined) return `${label}: ${flag} takes a value`;
      if (flag === '--body-file' && value === '-') return `${label}: --body-file - (stdin) is not allowed; write the report to a file`;
      if (flag === '--repo' || flag === '-R') repos.push(value);
      continue;
    }
    if (a.startsWith('-')) return `${label} option ${a} is not allowed`;
    positional.push(a);
  }
  if (!positional.length) return `${label} needs the pull request (a number with --repo, or its URL)`;
  const url = PR_ARTIFACT_URL.exec(positional[0]);
  if (positional[0].includes('/') && !url) return `${label}: the pull request must be a number or a https://github.com/<owner>/<repo>/pull/<n> URL`;
  if (!url && !/^\d+$/.test(positional[0])) return `${label}: the pull request must be a number or its URL, not ${positional[0]}`;
  if (action === 'list' && positional.length !== 1) return `${label} takes exactly one pull request`;
  const named = [...(url ? [url[1]] : []), ...repos.map((r) => parseRepo(r))].map((r) => r?.toLowerCase());
  if (!named.length) return `${label} needs an explicit --repo <owner/name> (or the PR URL) during a brief2app run`;
  const bad = named.find((r) => !r || !allowedRepos.has(r));
  if (bad !== undefined || named.some((r) => r !== named[0])) return `${label} against ${[...new Set(repos.concat(url ? [url[1]] : []))].join(', ')} is not allowed`;
  return null;
}

const LABEL_VALUE_FLAGS = {
  create: { '--color': 'color', '-c': 'color', '--description': 'description', '-d': 'description', '--repo': 'repo', '-R': 'repo' },
  edit: { '--color': 'color', '-c': 'color', '--description': 'description', '-d': 'description', '--name': 'name', '-n': 'name', '--repo': 'repo', '-R': 'repo' },
};

/**
 * `gh label create|edit` (human decision 2026-12-28: a run task created the labels of the human's label guide).
 * The repo is `--repo`/`-R`, else the cwd's: every GitHub remote of the cwd (and of each earlier `cd` target) must be
 * allowed, and GH_REPO/GH_HOST must not be set; when it cannot be determined, it is refused.
 * Run repos (`projectRepos`): create and edit any label. The other repos where brief2app opens pull requests
 * (`prRepos`: the improvement target and the user's fork, human decision 2026-12-31): only `gh label create brief2app`,
 * so the label every brief2app PR carries (ADR-039) can be created there once.
 * Allowed: one literal label name, --color <hex>, --description, --repo, and for edit --name; never `create --force`
 * (it overwrites an existing label's colour and description; `gh label edit` is the way to change one), and never
 * `gh label delete` or `clone` (refused as any other gh command). Literal arguments only: the caller refuses shell
 * expansions in gh writes before this runs.
 * opts: {projectRepos: Set<lowercase owner/repo>, prRepos: Set<lowercase owner/repo> (defaults to projectRepos),
 * cwdRepos: () => string[]|null, ghEnv: string|null (why GH_REPO/GH_HOST cannot be trusted)}. Returns null when allowed, else the reason.
 */
export function checkLabelWrite(seg, action, { projectRepos, prRepos = projectRepos, cwdRepos, ghEnv }) {
  const at = seg.indexOf(action, seg.indexOf('label') + 1);
  if (seg.slice(1, at).some((a) => a.startsWith('-'))) return `gh label ${action}: put options after the subcommand`;
  const flags = LABEL_VALUE_FLAGS[action];
  const values = {};
  const positional = [];
  const rest = seg.slice(at + 1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (action === 'create' && (a === '--force' || a === '-f' || a.startsWith('--force='))) {
      return 'gh label create --force is not allowed: it overwrites an existing label\'s colour and description; change an existing label with gh label edit';
    }
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    if (Object.hasOwn(flags, flag)) {
      const v = inline !== undefined ? inline : rest[++i];
      if (v === undefined || (inline === undefined && v.startsWith('-') && flags[flag] !== 'description')) return `gh label ${action} ${flag} takes a value`;
      values[flags[flag]] = v;
      continue;
    }
    if (a === '--') { positional.push(...rest.slice(i + 1)); break; }
    if (a.startsWith('-')) return `gh label ${action} option ${a} is not allowed (only ${Object.keys(flags).filter((f) => f.startsWith('--')).join(', ')})`;
    positional.push(a);
  }
  if (positional.length !== 1 || !positional[0]) return `gh label ${action} takes exactly one label name`;
  if (values.color !== undefined && !/^#?[0-9a-fA-F]{6}$/.test(values.color)) return `gh label ${action}: --color must be a 6-digit hex colour, not ${values.color}`;
  const where = [...new Set([...projectRepos, ...prRepos])].join(', ') || 'none resolved';
  const scope = (repos) => {
    const only = repos.filter((r) => !projectRepos.has(r));
    if (only.length && (action !== 'create' || positional[0] !== PR_LABEL)) return `gh label ${action} ${positional[0]} on ${only[0]} is not allowed: outside the run's repos only \`gh label create ${PR_LABEL}\` is`;
    return null;
  };
  if (values.repo !== undefined) {
    const repo = parseRepo(values.repo)?.toLowerCase();
    if (!repo || !prRepos.has(repo)) return `gh label ${action} against ${values.repo} is not allowed (the repos where pull requests may be opened: ${where})`;
    return scope([repo]);
  }
  if (ghEnv) return `gh label ${action} without --repo is not allowed when ${ghEnv}; pass --repo <owner/name> of a repo where pull requests may be opened`;
  const repos = cwdRepos();
  if (!repos?.length) return `gh label ${action}: the target repo cannot be determined from the working directory; pass --repo <owner/name> of a repo where pull requests may be opened`;
  const other = repos.find((r) => !prRepos.has(r));
  if (other) return `gh label ${action} in a repo whose remotes include ${other} is not allowed (the repos where pull requests may be opened: ${where}); pass --repo <owner/name>`;
  return scope(repos);
}

const LABEL_LIST_FLAGS = new Set(['--repo', '-R', '--json', '--jq', '-q', '--limit', '-L', '--search', '-S']);

/**
 * `gh label list --repo <owner/repo>`: read-only, so an agent can check whether the brief2app label exists before
 * creating it (human decision 2026-12-31). Explicit --repo on a repo where pull requests may be opened; output
 * flags only (--json, --jq, --limit, --search); no --web.
 */
export function checkLabelList(seg, prRepos) {
  const at = seg.indexOf('list', seg.indexOf('label') + 1);
  if (seg.slice(1, at).some((a) => a.startsWith('-'))) return 'gh label list: put options after the subcommand';
  const rest = seg.slice(at + 1);
  let repo;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const flag = a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    if (!a.startsWith('-')) return `gh label list takes no argument, not ${a}`;
    if (!LABEL_LIST_FLAGS.has(flag)) return `gh label list option ${a} is not allowed (only ${[...LABEL_LIST_FLAGS].filter((f) => f.startsWith('--')).join(', ')})`;
    const v = flag === a ? rest[++i] : a.slice(flag.length + 1);
    if (v === undefined) return `gh label list ${flag} takes a value`;
    if (flag === '--repo' || flag === '-R') repo = v;
  }
  if (repo === undefined) return 'gh label list needs an explicit --repo <owner/name> during a brief2app run';
  const parsed = parseRepo(repo)?.toLowerCase();
  if (!parsed || !prRepos.has(parsed)) return `gh label list against ${repo} is not allowed (the repos where pull requests may be opened: ${[...prRepos].join(', ') || 'none resolved'})`;
  return null;
}

/** `gh pr create` must carry the brief2app label (human decision 2026-12-31, ADR-039); the reason names the fix. */
export function checkPrCreateLabel(seg, repoFlag) {
  if (hasPrLabel(seg.slice(1))) return null;
  const repo = parseRepo(repoFlag ?? '') || '<owner/repo>';
  return `gh pr create must carry the ${PR_LABEL} label (human rule 2026-12-31: every brief2app pull request does): add --label ${PR_LABEL}. If the label does not exist on ${repo} yet, create it once with \`${labelCreateCommand(repo)}\` (\`gh label list --repo ${repo}\` shows what exists), then run gh pr create again with --label ${PR_LABEL}`;
}

/**
 * Decide on one Bash command. ctx: {cwd, projectRoot (where `git -c` is refused), projectRepo, projectRepos?:Set<lowercase owner/repo>,
 * improveRepos:Set<lowercase owner/repo>, improveTarget?:lowercase owner/repo, proofLabel?, exec}. projectRepos (multi-repo
 * workspaces) wins over projectRepo. improveTarget (selfImprove on) also allows improve/* pushes to a GitHub fork of it.
 * Returns null if allowed, else a reason string.
 */
export function checkCommand(command, ctx) {
  const exec = ctx.exec || defaultExec;
  const projectSet = () => ctx.projectRepos ?? new Set(ctx.projectRepo ? [ctx.projectRepo.toLowerCase()] : []);
  /** The repos where brief2app may open pull requests: the run's repos, the improvement target and the user's fork of it. */
  const prRepos = () => new Set([...projectSet(), ...ctx.improveRepos, ctx.improveTarget].filter(Boolean).map((r) => r.toLowerCase()));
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
  const segs = segments(command);
  // A loop runs its commands many times with changing variables, so a gh write in it cannot be checked once.
  const inLoop = segs.some((s) => LOOP_WORDS.has(s[0]));
  // GH_REPO / GH_HOST choose the repo or host of a gh command that has no --repo.
  const ghEnvWord = segs.flat().find((a) => /^GH_(REPO|HOST)=/.test(a));
  const env = ctx.env || {};
  const ghEnv = ghEnvWord ? `the command sets ${ghEnvWord.split('=')[0]}`
    : env.GH_REPO ? 'GH_REPO is set in the environment'
      : env.GH_HOST && env.GH_HOST !== 'github.com' ? 'GH_HOST is set in the environment' : null;
  /** Lowercase owner/repo of every remote where a cwd-relative gh command may run; null when unknown. */
  const cwdRepos = () => {
    if (cdUnknown) return null;
    const repos = new Set();
    for (const dir of new Set([ctx.cwd, ...cdTargets])) {
      let out;
      try { out = String(exec('git', ['-C', dir, 'remote', '-v'])); } catch { return null; }
      const urls = out.split('\n').map((l) => l.trim().split(/\s+/)[1]).filter(Boolean);
      if (!urls.length) return null;
      for (const u of urls) {
        const r = githubRepo(u);
        if (!r) return null;
        repos.add(r);
      }
    }
    return [...repos];
  };
  for (const raw of segs) {
    // GIT_CONFIG_*, GIT_DIR, ... in the environment can redirect a push after we inspect it
    // (export/env/prefix forms alike; fail closed on any GIT_*= word)
    if (raw.some((a) => /^GIT_\w*=/.test(a))) {
      return 'setting GIT_* environment variables is not allowed during a brief2app run';
    }
    const seg = stripPrefix(raw);
    if (!seg.length) continue;
    if (/[$`]/.test(seg[0]) || seg[0].includes(BRACE)) return `command name "${seg[0].replace(BRACE, '')}" comes from a substitution or brace expansion and cannot be checked`;
    const cmd = path.basename(seg[0]);
    if (cmd === 'git') {
      const reason = gitBraceReason(seg);
      if (reason) return reason;
    }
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
      if (seg.length !== 2 || !target || /[$`~]/.test(target) || target.includes(BRACE) || target === '-' || target.startsWith(LITERAL)) cdUnknown = true;
      else for (const base of [ctx.cwd, ...cdTargets]) cdTargets.push(path.resolve(base, target));
    }
    if (cmd === 'hub') return 'hub is not allowed during a brief2app run; use gh';
    if (['find', 'parallel', 'watch'].includes(cmd) && seg.slice(1).some((a) => /^(git|gh)$/.test(path.basename(a.replace(/[\\'"]/g, ''))))) {
      return `running git/gh through "${cmd}" is not allowed during a brief2app run; run it as its own command`;
    }
    if (cmd === 'curl' && seg.some((a) => /api\.github\.com/.test(a))) return 'direct GitHub API calls with curl are not allowed; use the allowed gh commands';

    if (cmd === 'git') {
      const g = parseGit(seg);
      if (g.unsafe) return g.unsafe;
      if (g.configs.length) {
        // `env -C <dir> git` / `sudo -D <dir> git`: the launcher changes the directory git runs in
        const gitAt = raw.findIndex((a) => path.basename(a) === 'git');
        const chdirLauncher = raw.slice(0, gitAt < 0 ? raw.length : gitAt).some((a) => /^(-C|-D|--chdir)(=|$)/.test(a));
        const reason = checkGitConfigOption(g, { bases: [ctx.cwd, ...cdTargets], cdUnknown, chdirLauncher, projectRoot: ctx.projectRoot, exec, existsSync });
        if (reason) return reason;
      }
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
        const p = pushDestinations(g.args, () => {
          const dirs = [...new Set([ctx.cwd, ...cdTargets].map((b) => (g.cwdOverride ? path.resolve(b, g.cwdOverride) : b)))];
          const branches = new Set();
          for (const dir of dirs) {
            try {
              const ref = String(exec('git', ['-C', dir, 'symbolic-ref', '-q', 'HEAD'])).trim();
              if (!ref.startsWith('refs/heads/')) return null; // detached or unreadable: fail closed
              branches.add(ref.slice('refs/heads/'.length));
            } catch {
              return null;
            }
          }
          return [...branches];
        });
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
      // Every other subcommand is local (human decision 2026-12-06): allowed unless denylisted.
      const reason = checkGitLocal(g, g.cwdOverride ? path.resolve(ctx.cwd, g.cwdOverride) : ctx.cwd, exec);
      if (reason) return reason;
      // rebase --exec, submodule foreach, bisect run, ...: the command they run gets the same checks as sh -c
      for (const inner of gitExecCommands(g.sub, g.args)) {
        if (/(^|[\s;&|(`/])(git|gh)([\s-]|$)/.test(inner.replace(/[\\'"]/g, ''))) {
          return `running git/gh through "git ${g.sub}" is not allowed during a brief2app run; run it as its own command`;
        }
        if ((ctx.depth || 0) < 3) {
          const r = checkCommand(inner, { ...ctx, depth: (ctx.depth || 0) + 1 });
          if (r) return r;
        }
      }
      continue;
    }

    if (cmd === 'gh') {
      const sub = seg.slice(1).filter((a) => !a.startsWith('-'));
      const [group, action] = sub;
      const repoFlag = flagValue(seg, ['--repo', '-R']);
      // A gh write is checked once, on its literal words: a shell-expanded argument (a variable, $(...), a backquote)
      // or a loop around it hides what it does (22 label creates ran from a `while read` loop, 2026-12-28).
      const ghWrite = group === 'api' ? ghApiWrites(seg) : !GH_READS.has(`${group} ${action}`);
      const literalReason = !ghWrite ? null
        : seg.slice(1).some((a) => SHELL_EXPANSION.test(a))
          ? `gh ${[group, action].filter(Boolean).join(' ')} with a shell-expanded argument ($VAR, $(...), a backquote or a brace expansion such as {a,b}) cannot be checked; write every argument literally (text from a file: --body-file <path>), as one command`
          : inLoop ? `gh ${[group, action].filter(Boolean).join(' ')} inside a shell loop cannot be checked; run each command literally, one per call` : null;
      if (literalReason && group !== 'api') return literalReason;
      if (group === 'auth' && action === 'status') continue;
      if (group === 'auth' && action === 'token') return 'gh auth token would print the credential; not allowed';
      if (group === 'repo' && action === 'fork') {
        if (seg.includes('--clone') && !seg.includes('--clone=false')) return 'gh repo fork must use --clone=false';
        continue;
      }
      if (group === 'repo' && action === 'view') continue; // read-only
      if (group === 'repo' && (action === 'sync' || action === 'clone')) {
        // Only the improvement target or the user's fork of it (resolved like improve/* pushes): a stale fork blocked
        // a plugin-improvement PR mid-run. Explicit repo, no other options except `sync --branch`, never --force.
        const rest = seg.slice(seg.indexOf(action) + 1);
        if (seg.slice(1, seg.indexOf(action)).some((a) => a.startsWith('-'))) return `gh repo ${action}: put options after the subcommand`;
        const positional = [];
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i];
          if (action === 'sync' && (a === '--branch' || a === '-b')) { if (!rest[i + 1] || rest[i + 1].startsWith('-')) return 'gh repo sync --branch takes a branch name'; i++; continue; }
          if (action === 'sync' && /^--branch=[^-]/.test(a)) continue;
          if (a.startsWith('-')) return `gh repo ${action} option ${a} is not allowed`;
          positional.push(a);
        }
        const max = action === 'clone' ? 2 : 1;
        if (!positional.length || positional.length > max) return `gh repo ${action} takes the repository explicitly${action === 'clone' ? ' and an optional directory' : ''}`;
        const repo = parseRepo(positional[0])?.toLowerCase();
        if (!repo || !improveAllowed(repo)) return `gh repo ${action} is allowed only for the improvement target or your fork of it, not ${positional[0]}`;
        continue;
      }
      if (group === 'pr' && action === 'merge') {
        // The orchestrator merges a PR once it is human-approved and green (skills/build reference). The guard checks only
        // the command shape: one PR on a workspace repo, explicit --repo, a merge method, --match-head-commit, and (workspace
        // owner's decision 2026-12-08) --admin, --auto, --disable-auto and --delete-branch; any other flag is denied.
        if (!repoFlag) return 'gh pr merge needs an explicit --repo <owner/name> during a brief2app run';
        if (!projectSet().has(parseRepo(repoFlag)?.toLowerCase())) return `gh pr merge against ${repoFlag} is not allowed`;
        if (seg.slice(1, seg.indexOf('merge')).some((a) => a.startsWith('-'))) return 'gh pr merge: put options after the PR, not before the subcommand';
        const rest = seg.slice(seg.indexOf('merge') + 1);
        const positional = [];
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i];
          const flag = a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
          if (flag === '--repo' || flag === '-R' || flag === '--match-head-commit') { if (flag === a) i++; continue; }
          if (/^(--merge|-m|--squash|-s|--rebase|-r|--admin|--auto|--disable-auto|--delete-branch|-d)$/.test(a)) continue;
          if (a.startsWith('-')) return `gh pr merge option ${a} is not allowed`;
          positional.push(a);
        }
        if (positional.length !== 1) return 'gh pr merge takes exactly one PR number, URL or branch';
        continue;
      }
      if (group === 'pr' && (action === 'create' || action === 'view' || action === 'list' || action === 'checks')) {
        const allowedRepos = prRepos();
        if (repoFlag && !allowedRepos.has(parseRepo(repoFlag)?.toLowerCase())) return `gh pr ${action} against ${repoFlag} is not allowed`;
        if (action === 'create') {
          const missing = checkPrCreateLabel(seg, repoFlag);
          if (missing) return missing;
          // The label is created here when the repo lacks it, so the PR never fails on a missing label (human decision 2027-01-01).
          ensurePrLabel(parseRepo(repoFlag ?? ''), exec);
        }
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
        // allowlisted flags only: no labels (but `edit --add-label brief2app` and `edit --remove-label <proof sign-off label>`),
        // reviewers, base-branch or milestone changes, no --edit-last/--web.
        if (!repoFlag) return `gh pr ${action} needs an explicit --repo <owner/name> during a brief2app run`;
        const prRepo = parseRepo(repoFlag)?.toLowerCase();
        const onImproveRepo = !projectSet().has(prRepo) && [...ctx.improveRepos, ctx.improveTarget].filter(Boolean).map((r) => r.toLowerCase()).includes(prRepo);
        if (!projectSet().has(prRepo) && !onImproveRepo) return `gh pr ${action} against ${repoFlag} is not allowed`;
        if (seg.slice(1, seg.indexOf(action)).some((a) => a.startsWith('-'))) return `gh pr ${action}: put options after the PR, not before the subcommand`;
        const valueFlags = action === 'comment' ? ['--body', '-b', '--body-file', '-F'] : ['--body', '-b', '--body-file', '-F', '--title', '-t'];
        const addLabel = action === 'edit' ? '--add-label' : null;
        const removeLabel = action === 'edit' ? '--remove-label' : null;
        const proofLabel = ctx.proofLabel || APPROVAL_LABEL;
        const rest = seg.slice(seg.indexOf(action) + 1);
        const positional = [];
        let content = false;
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i];
          const flag = a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
          if (flag === '--repo' || flag === '-R') { if (flag === a) i++; continue; }
          if (valueFlags.includes(flag)) { content = true; if (flag === a) i++; continue; }
          if (flag === addLabel) {
            // the brief2app label only (human decision 2026-12-31, ADR-039): the backfill of a PR opened without it
            const v = flag === a ? rest[++i] : a.slice(flag.length + 1);
            // the proof sign-off label is the human's alone (human decision 2027-01-01): an agent never signs off a report
            if (v === proofLabel) return `gh pr edit --add-label ${proofLabel} is for the human only: it signs off the verification report after reading it (docs/PROOF.md, Human sign-off)`;
            if (v !== PR_LABEL) return `gh pr edit --add-label is allowed only for ${PR_LABEL}, not ${v ?? 'nothing'}`;
            content = true;
            continue;
          }
          if (flag === removeLabel) {
            // only the proof sign-off label, when a new report makes the old sign-off stale (docs/PROOF.md, Human sign-off)
            const v = flag === a ? rest[++i] : a.slice(flag.length + 1);
            if (v !== proofLabel) return `gh pr edit --remove-label is allowed only for ${proofLabel}, not ${v ?? 'nothing'}`;
            content = true;
            continue;
          }
          if (a.startsWith('-')) return `gh pr ${action} option ${a} is not allowed`;
          positional.push(a);
        }
        if (positional.length !== 1) return `gh pr ${action} takes exactly one PR number, URL or branch`;
        if (!content) return `gh pr ${action} needs ${action === 'comment' ? '--body or --body-file' : `--body, --body-file, --title, --add-label ${PR_LABEL} or --remove-label ${proofLabel}`} (no editor during a run)`;
        if (onImproveRepo) {
          // On the improvement target or fork, only the run's own improvement PRs (head branch improve/*), never other PRs there.
          let head = '';
          try { head = String((ctx.exec || defaultExec)('gh', ['pr', 'view', positional[0], '--repo', prRepo, '--json', 'headRefName', '--jq', '.headRefName'])).trim(); } catch { /* unknown: not allowed */ }
          if (!head.startsWith('improve/')) return `gh pr ${action} on ${repoFlag} is allowed only for improve/* PRs`;
        }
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
      if (group === 'extension') {
        const reason = checkExtension(seg);
        if (reason) return reason;
        continue;
      }
      if (group === 'pr-artifact') {
        const reason = checkPrArtifact(seg, action, prRepos());
        if (reason) return reason;
        continue;
      }
      if (group === 'label' && (action === 'create' || action === 'edit')) {
        const reason = checkLabelWrite(seg, action, { projectRepos: projectSet(), prRepos: prRepos(), cwdRepos, ghEnv });
        if (reason) return reason;
        continue;
      }
      if (group === 'label' && action === 'list') {
        const reason = checkLabelList(seg, prRepos());
        if (reason) return reason;
        continue;
      }
      if (group === 'api') {
        // gh fills {owner}, {repo} and {branch} from the cwd's repo: a write names its repo literally, so the workspace check applies.
        if (ghWrite && seg.slice(seg.indexOf('api') + 1).some((a) => GH_PLACEHOLDER.test(a))) {
          return 'gh api write with a {owner}, {repo} or {branch} placeholder is not allowed: gh fills it from the current directory\'s repo; write the owner/repo literally (review reply: gh api repos/<owner>/<repo>/pulls/<n>/comments/<id>/replies -f body="...")';
        }
        const improveRepos = new Set([...ctx.improveRepos, ctx.improveTarget].filter(Boolean).map((r) => r.toLowerCase()));
        const comment = checkCommentPost(seg, projectSet(), { repos: improveRepos, isImprovePr: (repo, n) => isImprovePr(exec, repo, n) });
        if (comment) return comment;
        if (comment === null) { if (literalReason) return literalReason; continue; }
        const branch = checkBranchCreate(seg, projectSet());
        if (branch) return branch;
        if (branch === null) { if (literalReason) return literalReason; continue; }
        const method = ghApiMethod(seg) ?? 'GET';
        if (method !== 'GET') return `gh api with method ${method} is not allowed`;
        if (seg.slice(seg.indexOf('api') + 1).some((a) => GH_API_FIELD.test(a))) return 'gh api with fields/input (implicit POST) is not allowed';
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

/** The proof sign-off label of the run (`proof.humanApproval.label`), default proof-approved. */
export function proofLabelOf(runDir) {
  const label = readJsonSafe(path.join(runDir, 'effective-config.json'))?.config?.proof?.humanApproval?.label;
  return typeof label === 'string' && label ? label : APPROVAL_LABEL;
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
    projectRoot: path.resolve(projectRoot),
    improveRepos: new Set([improve.target, improve.fork].filter(Boolean).map((r) => r.toLowerCase())),
    // Before the G5 flow writes improve.json, selfImprove.mode on still lets improve/* go to the target or a fork of it.
    get improveTarget() { return improveTargetOf(run.dir); },
    get proofLabel() { return proofLabelOf(run.dir); },
    exec,
    env,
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
