// Review threads of one PR. Human rule (2026-12-29): "we can consider a thread completed only when thread is
// resolved, else we can post a message if there is some reply expected from us, if the comments accepts the change
// then resolve the thread". `pr-threads` is read-only (`gh api graphql` queries of the PR's reviewThreads, all pages,
// no LLM): it lists every unresolved thread with its action, `reply_or_resolve` (the last comment is not ours) or
// `wait` (it is). `resolve-thread` is the one write: the resolveReviewThread mutation, only for a tracked PR's
// unresolved thread whose last comment is the reviewer's (resolved after their acceptance, never right after our
// own reply), logged to the run's logs. The developer runs `pr-threads` before it returns done on a fix round; its
// result file is what the SubagentStop check (artifact-check) reads, so the stop check needs no network.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readJsonIfExists, writeJson, logEvent } from '../../util/fsutil.mjs';
import { threadStatus, isOurs } from './pr-digest.mjs';
import { fetchThreads } from './pr-query.mjs';

export { threadStatus };

const KEY = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/;
/** Exit code of `pr-threads` while any review thread is unresolved (1 stays for errors, 64 for usage). */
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
 * resolved, replyOrResolve, wait, unresolved, unanswered }`: `unresolved` lists every unresolved thread with its
 * `action` (`threadStatus`), `open` counts them, `replyOrResolve` and `wait` count the two actions, `resolved` the
 * resolved threads, and `unanswered` is the `reply_or_resolve` subset (the name earlier versions used). The PR is
 * ready only with `open` 0. `complete` is false when the PR had more threads than the pages read.
 */
export async function checkThreads({ runDir, key, selfLogin = null, gh = runGh, now = Date.now }) {
  const p = parsePrKey(key);
  if (!p) throw new Error(`not a PR key: ${key} (use owner/repo#n)`);
  const { threads, complete } = await fetchThreads({ repo: p.repo, number: p.number }, gh);
  const st = threadStatus(threads, { selfLogin });
  const result = {
    pr: p.key, checkedAt: new Date(now()).toISOString(), complete, open: st.open, resolved: st.resolved,
    replyOrResolve: st.replyOrResolve.length, wait: st.wait.length, unresolved: st.unresolved, unanswered: st.replyOrResolve,
  };
  if (runDir) writeJson(threadsFile(runDir, p.key), result);
  return result;
}

/** The resolveReviewThread mutation: the only GraphQL write brief2app sends, from `resolve-thread` alone. */
export const RESOLVE_MUTATION = `mutation ResolveThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}`;

/**
 * Resolve one review thread after the reviewer accepted the change. `target` is the thread's GraphQL node id or its
 * root review-comment id. Refuses a PR that is neither in the run's pr-tracker.json nor an improve/* PR (head branch,
 * read with `gh pr view`) of one of `improveRepos` (lowercase owner/repo of the improvement target and fork: the
 * run's own plugin-improvement PRs are not tracked, 2026-12-31), a thread that is not found or
 * already resolved, and a thread whose last comment is ours (we resolve only after the reviewer's acceptance, never
 * right after our own reply). Reads the threads fresh, sends the mutation through `gh`, logs the write to the run's
 * logs (`logs/orchestrator.jsonl`, event `review-thread-resolved`) and returns `{ pr, id, threadId, resolved, reason,
 * lastId, lastAuthor }`.
 */
export async function resolveThread({ runDir, key, target, reason, selfLogin = null, improveRepos = new Set(), gh = runGh, now = Date.now }) {
  const p = parsePrKey(key);
  if (!p) throw new Error(`not a PR key: ${key} (use owner/repo#n)`);
  const why = String(reason ?? '').trim();
  if (!why) throw new Error('resolve-thread needs --reason (for example "accepted: <what the reviewer said>")');
  const prs = trackerPrs(readJsonIfExists(path.join(runDir, 'artifacts', 'pr-tracker.json')));
  const tracked = Object.keys(prs).some((k) => parsePrKey(k)?.key.toLowerCase() === p.key.toLowerCase());
  if (!tracked && !isImprovePr(p, improveRepos, gh)) {
    throw new Error(`${p.key} is not in this run's pr-tracker.json: resolve-thread only resolves threads of the run's PRs and of its improve/* PRs on the improvement target`);
  }
  const want = String(target ?? '').trim();
  if (!want) throw new Error('resolve-thread needs a thread id or a root review-comment id');
  const { threads } = await fetchThreads({ repo: p.repo, number: p.number }, gh);
  const t = threads.find((x) => (/^\d+$/.test(want) ? String(x.id) === want : x.threadId === want));
  if (!t) throw new Error(`${p.key}: no review thread ${want} (give its thread id or its root review-comment id from pr-threads)`);
  if (t.resolved) throw new Error(`${p.key}: thread ${t.id} is already resolved`);
  const last = t.last?.id != null ? t.last : { id: t.id, author: t.author, body: t.body };
  if (isOurs(last, t, selfLogin)) {
    throw new Error(`${p.key}: the last comment of thread ${t.id} (${last.id}) is ours: resolve a thread only after the reviewer accepted the change; wait for their answer`);
  }
  if (!t.threadId) throw new Error(`${p.key}: thread ${t.id} has no thread id`);
  const res = JSON.parse(String(await gh(['api', 'graphql', '-f', `query=${RESOLVE_MUTATION}`, '-f', `threadId=${t.threadId}`])));
  if (res.errors?.length) throw new Error(`graphql: ${res.errors.map((e) => e.message).join('; ')}`);
  const resolved = res.data?.resolveReviewThread?.thread?.isResolved === true;
  if (!resolved) throw new Error(`${p.key}: GitHub did not resolve thread ${t.id}`);
  const result = { pr: p.key, id: t.id, threadId: t.threadId, resolved, reason: why, lastId: last.id, lastAuthor: last.author ?? null };
  logEvent(path.join(runDir, 'logs'), { ts: new Date(now()).toISOString(), runId: path.basename(runDir), role: 'orchestrator', event: 'review-thread-resolved', ...result });
  return result;
}

/** Whether the PR is on an improvement repo and its head branch is improve/*; unknown counts as no. */
function isImprovePr(p, improveRepos, gh) {
  if (!improveRepos.has(p.repo.toLowerCase())) return false;
  try { return String(gh(['pr', 'view', String(p.number), '--repo', p.repo, '--json', 'headRefName', '--jq', '.headRefName'])).trim().startsWith('improve/'); } catch { return false; }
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
 * during this round (`checkedAt` not before `fixing.since`), complete, with no `reply_or_resolve` thread (`wait`
 * threads are the reviewer's turn and do not hold the developer). Reads run files only, no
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
    const reply = `gh api repos/${p.repo}/pulls/${p.number}/comments/<id>/replies -f body="Fixed in <sha>: <what changed>" (or body="Not changed: <reason>") when a reply is expected, or R/bin/b2a resolve-thread ${runId} ${p.key} <id> --reason "accepted: <what the reviewer said>" when the reviewer accepted the change`;
    const res = read(threadsFile(runDir, key));
    const since = Date.parse(prs[key].fixing?.since ?? '');
    if (!res || !Array.isArray(res.unanswered)) {
      errors.push(`${p.key}: fix round without a thread check. Run ${run}, handle each reply_or_resolve thread: ${reply}; then run it again until no reply_or_resolve thread is left`);
    } else if (Number.isFinite(since) && !(Date.parse(res.checkedAt) >= since)) {
      errors.push(`${p.key}: the last thread check (${res.checkedAt}) is older than this fix round. Run ${run} again after your replies`);
    } else if (res.complete === false) {
      errors.push(`${p.key}: the last thread check did not read every review thread (too many pages). Handle each listed thread, then ask the human to check the rest`);
    } else if (res.unanswered.length) {
      errors.push(`${p.key}: ${res.unanswered.length} unresolved review thread(s) whose last comment is not yours (reply_or_resolve; ids ${res.unanswered.map((u) => (u.lastId != null && u.lastId !== u.id ? `${u.id} (last ${u.lastId} by ${u.lastAuthor})` : u.id)).join(', ')}). Read each last comment, then ${reply}, one command each (a PR comment does not count), then run ${run} again`);
    }
  }
  return errors;
}
