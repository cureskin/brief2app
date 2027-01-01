import { GH_API_FIELD, ghApiMethod } from './api.mjs';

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
export function isImprovePr(exec, repo, n) {
  try { return String(exec('gh', ['pr', 'view', String(n), '--repo', repo, '--json', 'headRefName', '--jq', '.headRefName'])).trim().startsWith('improve/'); } catch { return false; }
}
