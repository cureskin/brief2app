import { BRACE } from '../../shell/parse.mjs';
import { parseGit } from './parse.mjs';

/** A word the shell expands: a variable, a command substitution (SUBST marker), a backquote or a brace expansion (BRACE marker). */
export const SHELL_EXPANSION = new RegExp(`[$\`${BRACE}]`);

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
