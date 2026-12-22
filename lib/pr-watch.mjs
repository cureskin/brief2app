// Read-only PR watcher for the continuous delivery flow: polls the PRs in pr-tracker.json with
// GET-only gh calls and exits as soon as one changes, so the orchestrator wakes only for news.
// It never writes to GitHub and never touches the tracker; its own state is pr-watch-state.json.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readJsonIfExists, writeJson } from './fsutil.mjs';
import { stallKeys } from './agent-health.mjs';

export const WATCH_DEFAULTS = Object.freeze({ intervalSec: 120, maxMinutes: 360, maxFailures: 5, noChecksMinutes: 5 });
export const EXIT_TIMEOUT = 8;

const KEY = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const VIEW_FIELDS = 'state,headRefOid,mergeable,mergedAt,closedAt,latestReviews,statusCheckRollup';

function runGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });
}

/** Tracker entries to watch: `open`, or merged/closed but not yet `reported`. Accepts `{prs: {...}}` or a flat map. */
export function watchedPrs(tracker) {
  if (!tracker || typeof tracker !== 'object') return [];
  const prs = tracker.prs && typeof tracker.prs === 'object' ? tracker.prs : tracker;
  const out = [];
  for (const [key, e] of Object.entries(prs)) {
    const m = KEY.exec(key);
    if (!m || !e || typeof e !== 'object') continue;
    if (e.state !== 'open' && e.reported) continue;
    out.push({ key, repo: m[1], number: Number(m[2]), ...(typeof e.headSha === 'string' && e.headSha ? { headSha: e.headSha } : {}) });
  }
  return out;
}

const maxId = (text) => text.split(/\s+/).filter(Boolean).map(Number).filter(Number.isFinite).reduce((a, b) => Math.max(a, b), 0);

/** Fingerprint of one PR from read-only gh calls (literal repo names, GET only). */
export async function fingerprint({ repo, number }, gh = runGh) {
  const view = JSON.parse(await gh(['pr', 'view', String(number), '--repo', repo, '--json', VIEW_FIELDS]));
  const issueComments = await gh(['api', '--method', 'GET', '--paginate', `repos/${repo}/issues/${number}/comments`, '--jq', '.[].id']);
  const reviewComments = await gh(['api', '--method', 'GET', '--paginate', `repos/${repo}/pulls/${number}/comments`, '--jq', '.[].id']);
  const checks = (view.statusCheckRollup || [])
    .map((c) => `${c.name ?? c.context ?? ''}|${c.status ?? c.state ?? ''}|${c.conclusion ?? ''}`)
    .sort();
  const reviews = (view.latestReviews || [])
    .map((r) => `${r.id ?? ''}|${r.state ?? ''}|${r.commit?.oid ?? ''}`)
    .sort();
  return {
    state: view.state ?? null,
    head: view.headRefOid ?? null,
    mergeable: view.mergeable ?? null,
    mergedAt: view.mergedAt ?? null,
    closedAt: view.closedAt ?? null,
    checks,
    reviews,
    issueCommentId: maxId(issueComments),
    reviewCommentId: maxId(reviewComments),
  };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const PENDING_CHECK = new Set(['QUEUED', 'IN_PROGRESS', 'PENDING', 'EXPECTED', 'WAITING', 'REQUESTED', '']);

/** Every check of a fingerprint (`name|status|conclusion`) has completed; false when there are none. */
export function checksDone(checks = []) {
  return checks.length > 0 && checks.every((c) => !PENDING_CHECK.has(String(c.split('|')[1] || '').toUpperCase()));
}

/**
 * Actionable fields that differ between the saved and the new fingerprint, and the fingerprint to save.
 * `checks` counts only when every check of the head has completed and the completed set differs (all checks of a
 * head finished, or a re-run finished with another result), never for one check starting or progressing: a CI run
 * used to wake the orchestrator about five times. A new head, review, comment, state or mergeability always counts.
 * `mergeable: UNKNOWN` (GitHub still computing) never counts as a change and keeps the last known value;
 * a new `CONFLICTING` always counts, so a conflict that stops CI still wakes the orchestrator.
 */
export function diffFingerprint(prev, next) {
  const save = { ...next };
  if (next.mergeable === 'UNKNOWN') save.mergeable = prev?.mergeable ?? null;
  if (!prev) return { fields: [], save };
  const fields = [];
  for (const f of ['state', 'head', 'mergedAt', 'closedAt', 'checks', 'reviews', 'issueCommentId', 'reviewCommentId']) {
    if (same(prev[f], save[f])) continue;
    if (f === 'checks' && !checksDone(save.checks)) continue;
    fields.push(f);
  }
  const known = (v) => v && v !== 'UNKNOWN';
  const was = prev.mergeable;
  const now = save.mergeable;
  if ((known(was) && known(now) && was !== now) || (now === 'CONFLICTING' && was !== 'CONFLICTING')) fields.push('mergeable');
  return { fields, save };
}

/**
 * An open PR whose head has had no check runs for `graceMs` counts once as the change `noChecks`:
 * CI did not start (usually a conflict), and nothing else would move until the timeout.
 */
export function markNoChecks(prev, save, fields, t, graceMs) {
  if (save.state !== 'OPEN' || save.checks.length) return;
  const sameHead = prev?.head === save.head;
  save.noChecksSince = sameHead && Number.isFinite(prev?.noChecksSince) ? prev.noChecksSince : t;
  save.noChecksReported = Boolean(sameHead && prev?.noChecksReported);
  if (!save.noChecksReported && t - save.noChecksSince >= graceMs) {
    fields.push('noChecks');
    save.noChecksReported = true;
  }
}

/** Lowercased text without HTML tags, quotes, backticks or asterisks, whitespace collapsed: the form finding titles are compared in. */
export const plainText = (s) => String(s ?? '').toLowerCase().replace(/<[^>]*>/g, '').replace(/['"`*‘’“”]/g, '').replace(/\s+/g, ' ').trim();

/**
 * Where to answer one bot finding. A review bot lists its findings in a PR-level issue comment (`<summary>…<b>Kind:</b>
 * Title</summary>`), whose id the reply endpoint `pulls/<n>/comments/<id>/replies` rejects: it takes only a review
 * comment id. Returns `thread <id>` for the root inline review comment (no `in_reply_to_id`, not written by `selfLogin`)
 * whose body holds the finding title (compared with `plainText`), else `no thread, PR-level comment <issueCommentId>`.
 */
export function replyTarget(finding, reviewComments, { issueCommentId, selfLogin } = {}) {
  const title = plainText(finding?.title);
  const root = title
    ? (reviewComments || []).find((c) => !c.in_reply_to_id && c.user?.login !== selfLogin && plainText(c.body).includes(title))
    : null;
  return root ? `thread ${root.id}` : `no thread, PR-level comment ${issueCommentId}`;
}

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A new head the orchestrator already recorded in the tracker (`headSha` from the developer's hand-off) is its own
 * news, not a reason to wake it: `head` is dropped from the reasons, so only other changes (checks completing, reviews,
 * comments, mergeability, state) wake it. `headSha` may be abbreviated (7+ characters). Tracker edits themselves
 * (`fixing`, `headSha`) never wake the watcher: it fingerprints GitHub only.
 */
export function dropKnownHead(fields, save, headSha) {
  if (!fields.includes('head') || typeof headSha !== 'string' || headSha.length < 7 || !String(save.head || '').startsWith(headSha)) return fields;
  return fields.filter((f) => f !== 'head');
}

/**
 * Stall check (agents-health) once per poll: returns the flagged agents when a stall not reported before appears,
 * else null. Reported stalls are kept as keys in pr-watch-state.json, so one stall wakes the orchestrator once.
 * A failing check is logged and skipped: it must never stop the PR watch.
 */
export function checkStalls(health, stateFile, now = Date.now, log = () => {}) {
  if (!health) return null;
  let flagged;
  try {
    flagged = health().flagged || [];
  } catch (err) {
    log(`agents-health failed, skipped: ${String(err.message).split('\n')[0]}`);
    return null;
  }
  const keys = stallKeys(flagged);
  const file = readJsonIfExists(stateFile) || {};
  const known = new Set(file.stalls || []);
  const fresh = keys.filter((k) => !known.has(k));
  if (!same(keys, file.stalls || [])) writeJson(stateFile, { ...file, stalls: keys, stallsAt: new Date(now()).toISOString() });
  return fresh.length ? flagged.filter((f) => fresh.includes(stallKeys([f])[0])) : null;
}

/**
 * Poll until a watched PR changes or a subagent stalls. Returns `{code, result}`:
 * code 0 with `{changed: [{pr, fields}]}` (fields of the fingerprint, or `noChecks`), `{changed: [], stalled: [...]}`
 * (new agents-health flags, when `health` is given) or `{changed: [], idle: true}`; code 8 with `{timeout: true}`.
 * Throws after `maxFailures` consecutive intervals in which a gh call failed.
 */
export async function watch({
  runDir, gh = runGh, now = Date.now, sleep = sleepReal, log = () => {},
  intervalSec = WATCH_DEFAULTS.intervalSec, maxMinutes = WATCH_DEFAULTS.maxMinutes, maxFailures = WATCH_DEFAULTS.maxFailures,
  noChecksMinutes = WATCH_DEFAULTS.noChecksMinutes, health = null,
}) {
  const trackerFile = path.join(runDir, 'artifacts', 'pr-tracker.json');
  const stateFile = path.join(runDir, 'artifacts', 'pr-watch-state.json');
  const start = now();
  let failures = 0;
  for (;;) {
    const stalled = checkStalls(health, stateFile, now, log);
    if (stalled) return { code: 0, result: { changed: [], stalled } };
    const prs = watchedPrs(readJsonIfExists(trackerFile));
    if (!prs.length) return { code: 0, result: { changed: [], idle: true } };
    const savedFile = readJsonIfExists(stateFile) || {};
    const saved = savedFile.prs || {};
    let fresh = {};
    try {
      for (const pr of prs) fresh[pr.key] = await fingerprint(pr, gh);
      failures = 0;
    } catch (err) {
      failures += 1;
      const msg = String(err.stderr || err.message).split('\n')[0];
      if (failures >= maxFailures) throw new Error(`gh failed ${failures} times in a row; last error: ${msg}`, { cause: err });
      log(`gh failed (${failures}/${maxFailures}), retrying next interval: ${msg}`);
      fresh = null;
    }
    if (fresh) {
      const changed = [];
      const next = {};
      for (const pr of prs) {
        const { fields: all, save } = diffFingerprint(saved[pr.key], fresh[pr.key]);
        const fields = dropKnownHead(all, save, pr.headSha);
        markNoChecks(saved[pr.key], save, fields, now(), noChecksMinutes * 60000);
        next[pr.key] = save;
        if (fields.length) changed.push({ pr: pr.key, fields });
      }
      if (!same(next, saved)) writeJson(stateFile, { ...savedFile, savedAt: new Date(now()).toISOString(), prs: next });
      if (changed.length) return { code: 0, result: { changed } };
    }
    if (now() - start >= maxMinutes * 60000) return { code: EXIT_TIMEOUT, result: { timeout: true } };
    await sleep(intervalSec * 1000);
  }
}
