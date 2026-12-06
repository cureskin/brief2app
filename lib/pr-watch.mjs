// Read-only PR watcher for the continuous delivery flow: polls the PRs in pr-tracker.json with
// GET-only gh calls and exits as soon as one changes, so the orchestrator wakes only for news.
// It never writes to GitHub and never touches the tracker; its own state is pr-watch-state.json.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readJsonIfExists, writeJson } from './fsutil.mjs';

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
    out.push({ key, repo: m[1], number: Number(m[2]) });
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

/**
 * Fields that differ between the saved and the new fingerprint, and the fingerprint to save.
 * `mergeable: UNKNOWN` (GitHub still computing) never counts as a change and keeps the last known value;
 * a new `CONFLICTING` always counts, so a conflict that stops CI still wakes the orchestrator.
 */
export function diffFingerprint(prev, next) {
  const save = { ...next };
  if (next.mergeable === 'UNKNOWN') save.mergeable = prev?.mergeable ?? null;
  if (!prev) return { fields: [], save };
  const fields = [];
  for (const f of ['state', 'head', 'mergedAt', 'closedAt', 'checks', 'reviews', 'issueCommentId', 'reviewCommentId']) {
    if (!same(prev[f], save[f])) fields.push(f);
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

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Poll until a watched PR changes. Returns `{code, result}`:
 * code 0 with `{changed: [{pr, fields}]}` (fields of the fingerprint, or `noChecks`) or `{changed: [], idle: true}`; code 8 with `{timeout: true}`.
 * Throws after `maxFailures` consecutive intervals in which a gh call failed.
 */
export async function watch({
  runDir, gh = runGh, now = Date.now, sleep = sleepReal, log = () => {},
  intervalSec = WATCH_DEFAULTS.intervalSec, maxMinutes = WATCH_DEFAULTS.maxMinutes, maxFailures = WATCH_DEFAULTS.maxFailures,
  noChecksMinutes = WATCH_DEFAULTS.noChecksMinutes,
}) {
  const trackerFile = path.join(runDir, 'artifacts', 'pr-tracker.json');
  const stateFile = path.join(runDir, 'artifacts', 'pr-watch-state.json');
  const start = now();
  let failures = 0;
  for (;;) {
    const prs = watchedPrs(readJsonIfExists(trackerFile));
    if (!prs.length) return { code: 0, result: { changed: [], idle: true } };
    const saved = readJsonIfExists(stateFile)?.prs || {};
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
        const { fields, save } = diffFingerprint(saved[pr.key], fresh[pr.key]);
        markNoChecks(saved[pr.key], save, fields, now(), noChecksMinutes * 60000);
        next[pr.key] = save;
        if (fields.length) changed.push({ pr: pr.key, fields });
      }
      if (!same(next, saved)) writeJson(stateFile, { savedAt: new Date(now()).toISOString(), prs: next });
      if (changed.length) return { code: 0, result: { changed } };
    }
    if (now() - start >= maxMinutes * 60000) return { code: EXIT_TIMEOUT, result: { timeout: true } };
    await sleep(intervalSec * 1000);
  }
}
