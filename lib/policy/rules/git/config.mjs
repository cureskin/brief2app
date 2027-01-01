import fs from 'node:fs';
import path from 'node:path';
import { LITERAL } from '../../shell/parse.mjs';
import { insideDir, realOr } from './paths.mjs';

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

export const GIT_REMOTE_READONLY = new Set(['get-url', 'show']);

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
