// Review-thread replies of one PR: which top-level inline review comments have no reply in their own thread.
// Read-only (`gh api` GETs of repos/<o>/<r>/pulls/<n>/comments, paginated), no LLM. The developer runs it before it
// returns done on a fix round; its result file is what the SubagentStop check (artifact-check) reads, so the stop
// check needs no network. Human rule: a review finding is answered by a reply in its own thread, not only by a PR comment.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readJsonIfExists, writeJson } from './fsutil.mjs';
import { findingTitle } from './pr-digest.mjs';

const KEY = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;
const ANSWER = /\b(Fixed in|Not changed|Moved to)\b/i;
/** Exit code of `pr-threads` when a thread has no reply (1 stays for errors, 64 for usage). */
export const EXIT_UNANSWERED = 2;

/** `{ repo, owner, name, number, key }` of an `owner/repo#n` key, else null. */
export function parsePrKey(key) {
  const m = KEY.exec(String(key ?? ''));
  return m ? { owner: m[1], name: m[2], repo: `${m[1]}/${m[2]}`, number: Number(m[3]), key: `${m[1]}/${m[2]}#${m[3]}` } : null;
}

const JQ = '.[] | {id, in_reply_to_id, login: .user.login, path, line, original_line, body}';

/** Every review comment of a PR: one `gh api --paginate` GET, one compact JSON object per line (`--jq`). */
export function fetchReviewComments({ repo, number }, gh = (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, maxBuffer: 64 << 20 })) {
  const outText = String(gh(['api', '--paginate', `repos/${repo}/pulls/${number}/comments?per_page=100`, '--jq', JQ]));
  return outText.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
}

/**
 * Root review comments (no `in_reply_to_id`) and whether each has a reply in its thread. GitHub sets every reply's
 * `in_reply_to_id` to the root's id. A reply answers the root when it was posted after it (a higher id) and is by
 * `selfLogin` when that is configured (the run's account), else by someone other than the root's author; a reply by
 * anyone that starts its answer with `Fixed in`, `Not changed` or `Moved to` also counts (a run that shares the
 * reviewer's account). REST does not expose a thread's resolved state, so a resolved thread without a reply is listed
 * too: the rule is a reply in each thread. Returns `{ unanswered: [{id, path, line, author, title}], answered }`.
 */
export function threadReplies(comments, { selfLogin = null } = {}) {
  const list = (comments || []).filter((c) => c && c.id != null);
  const login = (c) => c.login ?? c.user?.login ?? null;
  const unanswered = [];
  let answered = 0;
  for (const root of list.filter((c) => !c.in_reply_to_id).sort((a, b) => a.id - b.id)) {
    const replies = list.filter((c) => c.in_reply_to_id === root.id && c.id > root.id);
    const ok = replies.some((r) => (selfLogin ? login(r) === selfLogin : login(r) !== login(root)) || ANSWER.test(String(r.body ?? '')));
    if (ok) { answered++; continue; }
    unanswered.push({ id: root.id, path: root.path ?? null, line: root.line ?? root.original_line ?? null, author: login(root), title: findingTitle(root.body) });
  }
  return { unanswered, answered };
}

/** Where `pr-threads` keeps its last result for a PR: `R/artifacts/pr-threads/<owner>__<repo>__<n>.json`. */
export const threadsFile = (runDir, key) => {
  const p = parsePrKey(key);
  return path.join(runDir, 'artifacts', 'pr-threads', `${p.owner}__${p.name}__${p.number}.json`);
};

/** One check: fetch, compute, write the result file. Returns `{ pr, checkedAt, answered, unanswered }`. */
export function checkThreads({ runDir, key, selfLogin = null, gh, now = Date.now }) {
  const p = parsePrKey(key);
  if (!p) throw new Error(`not a PR key: ${key} (use owner/repo#n)`);
  const { unanswered, answered } = threadReplies(fetchReviewComments(p, gh), { selfLogin });
  const result = { pr: p.key, checkedAt: new Date(now()).toISOString(), answered, unanswered };
  if (runDir) writeJson(threadsFile(runDir, p.key), result);
  return result;
}

const trackerPrs = (t) => (t && typeof t === 'object' ? (t.prs && typeof t.prs === 'object' ? t.prs : t) : {});
const isOpen = (e) => !e?.state || String(e.state).toLowerCase() === 'open';

/** Whether a message names the PR: its key, URL or `<repo>#<n>`. */
function mentions(message, key) {
  const p = parsePrKey(key);
  const m = String(message ?? '');
  return m.includes(p.key) || m.includes(`${p.repo}/pull/${p.number}`) || new RegExp(`\\b${p.name.replace(/[.]/g, '\\.')}#${p.number}\\b`).test(m);
}

/**
 * Stop check for a developer returning `done`: every open tracker PR in a fix round (`fixing` set) whose `developer`
 * is this agent (narrowed to the PRs its message names when it has several) needs a `pr-threads` result written
 * during this round (`checkedAt` not before `fixing.since`) with no unanswered thread. Reads run files only, no
 * network; an unreadable tracker checks nothing (an unreadable result file counts as missing). Returns the errors
 * (empty when the stop may go on).
 */
export function fixRoundThreadErrors(runDir, agentName, message) {
  const read = (f) => { try { return readJsonIfExists(f); } catch { return null; } };
  const prs = trackerPrs(read(path.join(runDir, 'artifacts', 'pr-tracker.json')));
  let keys = Object.keys(prs).filter((k) => parsePrKey(k) && prs[k] && prs[k].fixing && prs[k].developer === agentName && isOpen(prs[k]));
  if (keys.length > 1) {
    const named = keys.filter((k) => mentions(message, k));
    if (named.length) keys = named;
  }
  const runId = path.basename(runDir);
  const errors = [];
  for (const key of keys) {
    const p = parsePrKey(key);
    const run = `R/bin/b2a pr-threads ${runId} ${p.key}`;
    const reply = `gh api repos/${p.repo}/pulls/${p.number}/comments/<id>/replies -f body="Fixed in <sha>: <what changed>" (or body="Not changed: <reason>")`;
    const res = read(threadsFile(runDir, key));
    const since = Date.parse(prs[key].fixing?.since ?? '');
    if (!res || !Array.isArray(res.unanswered)) {
      errors.push(`${p.key}: fix round without a thread check. Run ${run}, reply in each unanswered thread with ${reply}, then run it again until it exits 0`);
    } else if (Number.isFinite(since) && !(Date.parse(res.checkedAt) >= since)) {
      errors.push(`${p.key}: the last thread check (${res.checkedAt}) is older than this fix round. Run ${run} again after your replies`);
    } else if (res.unanswered.length) {
      errors.push(`${p.key}: ${res.unanswered.length} review thread(s) without a reply in the thread (ids ${res.unanswered.map((u) => u.id).join(', ')}). A PR comment does not count: reply in each thread with ${reply}, its own command, then run ${run} again`);
    }
  }
  return errors;
}
