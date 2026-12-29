// Review-thread replies of one PR: which unresolved review threads need a reply (their last comment is not ours).
// Read-only (`gh api graphql` queries of the PR's reviewThreads with their isResolved and isOutdated flags, all
// pages), no LLM. The developer runs it before it returns done on a fix round; its result file is what the
// SubagentStop check (artifact-check) reads, so the stop check needs no network. Human rule: a review finding is
// answered by a reply in its own thread, not only by a PR comment, and a reviewer's follow-up needs a new reply.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readJsonIfExists, writeJson } from './fsutil.mjs';
import { threadStatus } from './pr-digest.mjs';
import { fetchThreads } from './pr-query.mjs';

export { threadStatus };

const KEY = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;
/** Exit code of `pr-threads` when a thread has no reply (1 stays for errors, 64 for usage). */
export const EXIT_UNANSWERED = 2;

/** `{ repo, owner, name, number, key }` of an `owner/repo#n` key, else null. */
export function parsePrKey(key) {
  const m = KEY.exec(String(key ?? ''));
  return m ? { owner: m[1], name: m[2], repo: `${m[1]}/${m[2]}`, number: Number(m[3]), key: `${m[1]}/${m[2]}#${m[3]}` } : null;
}

const runGh = (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, maxBuffer: 64 << 20 });

/** Where `pr-threads` keeps its last result for a PR: `R/artifacts/pr-threads/<owner>__<repo>__<n>.json`. */
export const threadsFile = (runDir, key) => {
  const p = parsePrKey(key);
  return path.join(runDir, 'artifacts', 'pr-threads', `${p.owner}__${p.name}__${p.number}.json`);
};

/**
 * One check: fetch every review thread, compute, write the result file. Returns `{ pr, checkedAt, complete, open,
 * answered, resolved, unanswered, awaitingReviewer }`: `unanswered` lists the unresolved threads that need a reply
 * (`status: needs_reply`), `awaitingReviewer` those whose last comment is ours; `open` counts both, `answered` the
 * latter, `resolved` the threads left out. `complete` is false when the PR had more threads than the pages read.
 */
export async function checkThreads({ runDir, key, selfLogin = null, gh = runGh, now = Date.now }) {
  const p = parsePrKey(key);
  if (!p) throw new Error(`not a PR key: ${key} (use owner/repo#n)`);
  const { threads, complete } = await fetchThreads({ repo: p.repo, number: p.number }, gh);
  const st = threadStatus(threads, { selfLogin });
  const result = {
    pr: p.key, checkedAt: new Date(now()).toISOString(), complete, open: st.open, answered: st.awaitingReviewer.length,
    resolved: st.resolved, unanswered: st.needsReply, awaitingReviewer: st.awaitingReviewer,
  };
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
 * during this round (`checkedAt` not before `fixing.since`), complete, with no unanswered thread. Reads run files only, no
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
    } else if (res.complete === false) {
      errors.push(`${p.key}: the last thread check did not read every review thread (too many pages). Reply in each listed thread, then ask the human to check the rest`);
    } else if (res.unanswered.length) {
      errors.push(`${p.key}: ${res.unanswered.length} unresolved review thread(s) whose last comment is not yours (ids ${res.unanswered.map((u) => (u.lastId != null && u.lastId !== u.id ? `${u.id} (last ${u.lastId} by ${u.lastAuthor})` : u.id)).join(', ')}). A PR comment does not count: read the last comment, reply in each thread with ${reply}, its own command, then run ${run} again`);
    }
  }
  return errors;
}
