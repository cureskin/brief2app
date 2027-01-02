// Read-only PR watcher for the continuous delivery flow: polls the PRs in pr-tracker.json with one GraphQL query each
// (lib/core/delivery/pr-query.mjs), keeps a sha256 state hash per PR, builds the digest (lib/core/delivery/pr-digest.mjs) and exits only when the
// digest gains an actionable line, or at once when a PR already needs action at start. Read-only: GraphQL queries and
// REST GETs, never a mutation; it never writes to GitHub or the tracker. Its own files are pr-watch-state.json and pr-digest.json under the run's artifacts.
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readJsonIfExists, writeJson, sha256 } from '../../util/fsutil.mjs';
import { stallKeys } from './agent-health.mjs';
import { fetchSnapshot } from './pr-query.mjs';
import { carryProof, proofConfig, recordOf, remoteStatus } from '../proof/proof.mjs';
import { prWatchConfig, digestPr, buildDigest, attemptLookups, sonarSeen, PR_WATCH_DEFAULTS } from './pr-digest.mjs';

export { plainText, replyTarget } from './pr-digest.mjs';

export const WATCH_DEFAULTS = Object.freeze({ intervalSec: PR_WATCH_DEFAULTS.intervalSec, maxMinutes: 360, maxFailures: 5, noChecksMinutes: 5 });
export const EXIT_TIMEOUT = 8;
/** Verdicts that wake the orchestrator when a PR gains them (or keeps one with a new head or reason). */
export const ACTIONABLE = Object.freeze(['MERGE', 'ROUTE', 'RERUN', 'CLOSED', 'MERGED']);

const KEY = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;

function runGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, maxBuffer: 64 << 20 });
}

/** Tracker entries to watch: `open`, or merged/closed but not yet `reported`. Accepts `{prs: {...}}` or a flat map. */
export function watchedPrs(tracker) {
  if (!tracker || typeof tracker !== 'object') return [];
  const prs = tracker.prs && typeof tracker.prs === 'object' ? tracker.prs : tracker;
  const out = [];
  for (const [key, e] of Object.entries(prs)) {
    const m = KEY.exec(key);
    if (!m || !e || typeof e !== 'object') continue;
    if (trackerState(e) !== 'open' && e.reported) continue;
    out.push({ key, repo: m[1], number: Number(m[2]), ...(typeof e.headSha === 'string' && e.headSha ? { headSha: e.headSha } : {}) });
  }
  return out;
}

/** A tracker entry's `state`, lowercase: older versions wrote GitHub's `MERGED`, `CLOSED` and `OPEN`. */
export const trackerState = (e) => (typeof e?.state === 'string' ? e.state.toLowerCase() : e?.state);

/** `merged` or `closed` when the tracker already records the PR as left (`state` in any case, or `mergedAt`), else null. */
export const recordedState = (e) => (trackerState(e) === 'merged' || e?.mergedAt ? 'merged' : trackerState(e) === 'closed' ? 'closed' : null);

/**
 * The digest entry of a PR the tracker already records as merged or closed, built from the tracker alone (no gh
 * call): `MERGED` or `CLOSED`, head from the tracker's `headSha`. Such entries are listed but never wake the watcher.
 */
export function recordedEntry(key, e, order = {}) {
  const state = recordedState(e);
  return {
    key,
    head: typeof e?.headSha === 'string' && e.headSha ? e.headSha.slice(0, 7) : null,
    verdict: state === 'merged' ? 'MERGED' : 'CLOSED',
    reasons: [state === 'merged' ? 'merged (recorded in the tracker)' : 'closed without merge (recorded in the tracker)'],
    complete: true,
    waitingFor: [],
    items: [],
    agent: order.prs?.[key]?.agent ?? e?.developer ?? null,
  };
}

/** Snapshot of one PR: one `gh api graphql` query (plus follow-up pages past 100 threads or checks). */
export const fingerprint = (pr, gh = runGh) => fetchSnapshot(pr, gh);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * A new head the orchestrator already recorded in the tracker (`headSha` from the developer's hand-off, 7+
 * characters, a prefix of the full head sha) is its own news: the head change alone is dropped as a reason to wake.
 * Tracker edits themselves (`fixing`, `headSha`) never wake the watcher.
 */
export const dropKnownHead = (head, headSha) => typeof headSha === 'string' && headSha.length >= 7 && String(head || '').startsWith(headSha);

/**
 * Whether a PR's new digest entry wakes the orchestrator: it gains a MERGE, ROUTE, RERUN, CLOSED or MERGED line,
 * or keeps such a verdict with a new reason or head. A move into WAIT never wakes (often the orchestrator's own
 * `fixing` mark), and neither does a first sight (the baseline) or a head the tracker already knows
 * (`fullHead` is the full sha of the new head; the digest keeps only 7 characters).
 */
export function isActionableChange(prev, next, headSha, fullHead = next.head) {
  if (!prev || !ACTIONABLE.includes(next.verdict)) return false;
  if (prev.verdict !== next.verdict || !same(prev.reasons, next.reasons)) return true;
  return prev.head !== next.head && !dropKnownHead(fullHead, headSha);
}

/**
 * Digest entries that already need the orchestrator: a `MERGE`, `ROUTE`, `RERUN`, `CLOSED` or `MERGED` verdict
 * (failed checks, open threads or bot findings, a conflict, a merge or close not yet reported, approved and green),
 * as `{pr, verdict, reasons}` in digest order. `WAIT` (pending CI, a fix round, a dependency) is never listed.
 */
export const actionableEntries = (digest) => (digest?.prs || [])
  .filter((e) => ACTIONABLE.includes(e.verdict))
  .map((e) => ({ pr: e.key, verdict: e.verdict, reasons: e.reasons }));

/** Since when an open head has had no check runs (kept across polls for the same head), or null. */
export function noChecksSince(prev, snapshot, t) {
  if (snapshot.state !== 'OPEN' || (snapshot.checks || []).length) return null;
  return prev?.snapshot?.head === snapshot.head && Number.isFinite(prev?.noChecksSince) ? prev.noChecksSince : t;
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

const files = (runDir) => ({
  tracker: path.join(runDir, 'artifacts', 'pr-tracker.json'),
  order: path.join(runDir, 'artifacts', 'merge-order.json'),
  state: path.join(runDir, 'artifacts', 'pr-watch-state.json'),
  digest: path.join(runDir, 'artifacts', 'pr-digest.json'),
});

/** Run attempt of a workflow run: one REST GET (`gh run view --json attempt`). */
async function runAttempt(gh, repo, runId) {
  const r = JSON.parse(await gh(['run', 'view', String(runId), '--repo', repo, '--json', 'attempt']));
  return Number(r.attempt) || 1;
}

/**
 * The artifact list read for an open PR whose proof is required: one `gh pr-artifact list` call (plus a compare when
 * the report is for an earlier head), repeated every poll until the head has a valid report (a `present` result is kept
 * for the same head, one carried over from an earlier head only until a republish). Null when proof is off or the PR is not open.
 */
async function proofOf(proofCfg, pr, snapshot, prevProof, record, gh) {
  if (!proofCfg.required || snapshot.state !== 'OPEN' || !snapshot.head) return null;
  if (prevProof?.head === snapshot.head && prevProof.status === 'present' && (!prevProof.headSha || prevProof.headSha === record?.headSha)) return prevProof;
  const remote = await remoteStatus({ gh, repo: pr.repo, number: pr.number, head: snapshot.head, name: proofCfg.artifactName });
  return { head: snapshot.head, ...(await carryProof({ gh, repo: pr.repo, head: snapshot.head, remote, record })) };
}

/**
 * One poll: read every watched PR the tracker still records as open (one GraphQL query each; an entry already
 * recorded as merged or closed is listed from the tracker without a gh call), recompute a PR's digest entry only when
 * its hash or its context (tracker `fixing`, dependencies, the no-checks grace, config) changed, and write the state
 * and `pr-digest.json` only when something changed. Returns `{ prs, recorded, changed, digest, digestFile, rate,
 * wrote }` (`prs`: the PRs queried; `recorded`: keys listed from the tracker), or `{ prs: [] }` when nothing is
 * tracked. gh errors propagate to the caller.
 */
export async function pollOnce({ runDir, gh = runGh, now = Date.now, config = {}, noChecksMinutes = WATCH_DEFAULTS.noChecksMinutes, warnings = [] }) {
  const f = files(runDir);
  const tracker = readJsonIfExists(f.tracker);
  const watched = watchedPrs(tracker);
  if (!watched.length) return { prs: [] };
  const trackerPrs = tracker.prs && typeof tracker.prs === 'object' ? tracker.prs : tracker;
  const prs = watched.filter((pr) => !recordedState(trackerPrs[pr.key]));
  const recorded = watched.filter((pr) => recordedState(trackerPrs[pr.key])).map((pr) => pr.key);
  const order = readJsonIfExists(f.order) || {};
  const cfg = prWatchConfig(config.prWatch);
  const requireApprovalOnHead = Boolean(config.requireApprovalOnHead);
  const savedFile = readJsonIfExists(f.state) || {};
  const saved = savedFile.prs || {};
  const t = now();

  const fetched = {};
  let rate = null;
  for (const pr of prs) {
    const r = await fingerprint(pr, gh);
    fetched[pr.key] = r;
    if (r.rate && (!rate || r.rate.remaining < rate.remaining)) rate = r.rate;
  }
  const snapshots = Object.fromEntries(Object.entries(fetched).map(([k, r]) => [k, r.snapshot]));
  const depsMerged = (k) => recordedState(trackerPrs[k]) === 'merged' || snapshots[k]?.state === 'MERGED';
  const sonarRepos = new Set(savedFile.sonarRepos || []);
  for (const pr of prs) if (sonarSeen(snapshots[pr.key], cfg)) sonarRepos.add(pr.repo);
  const proofCfg = proofConfig(config.proof);
  const cfgHash = sha256(JSON.stringify({ cfg, proofCfg, requireApprovalOnHead, selfLogin: order.selfLogin ?? null }));

  const next = {};
  const changed = [];
  for (const pr of prs) {
    const prev = saved[pr.key];
    const { snapshot, hash } = fetched[pr.key];
    const since = noChecksSince(prev, snapshot, t);
    const meta = order.prs?.[pr.key] || {};
    const record = recordOf(runDir, pr.key, proofCfg.artifactName);
    const read = await proofOf(proofCfg, pr, snapshot, prev?.proof, record, gh);
    // read every poll: a republish for the same head can add or clear problems while the cached `present` stays
    const proofRemote = read && { ...read, problems: record?.headSha === (read.headSha ?? snapshot.head) ? record.problems : undefined };
    const ctx = {
      proof: proofRemote && { status: proofRemote.status, kind: proofRemote.kind ?? null, publishedFor: proofRemote.publishedFor ?? null, headSha: proofRemote.headSha, changed: proofRemote.changed, problems: proofRemote.problems },
      fixing: Boolean(trackerPrs[pr.key]?.fixing),
      developer: trackerPrs[pr.key]?.developer ?? null,
      deps: (meta.dependsOn || []).map((d) => [d, depsMerged(d)]),
      agent: meta.agent ?? null,
      hold: meta.hold ?? null,
      noChecksDue: since !== null && t - since >= noChecksMinutes * 60000,
      sonarExpected: sonarRepos.has(pr.repo),
      cfgHash,
    };
    const ctxHash = sha256(JSON.stringify(ctx));
    const attempts = { ...(prev?.snapshot?.head === snapshot.head ? prev?.attempts || {} : {}) };
    let digest = prev?.digest;
    if (!digest || prev.hash !== hash || prev.ctxHash !== ctxHash) {
      for (const { checkRunId, runId } of attemptLookups(snapshot, cfg, attempts)) attempts[checkRunId] = await runAttempt(gh, pr.repo, runId);
      digest = digestPr(pr.key, snapshot, cfg, {
        tracker: trackerPrs[pr.key], order, depsMerged, attempts, noChecksDue: ctx.noChecksDue, sonarExpected: ctx.sonarExpected, requireApprovalOnHead,
        proof: { cfg: proofCfg, remote: proofRemote },
      });
    }
    next[pr.key] = { hash, ctxHash, snapshot, digest, digestLine: `${digest.verdict} ${digest.reasons.join('; ')}`, noChecksSince: since, attempts, proof: proofRemote };
    if (isActionableChange(prev?.digest, digest, pr.headSha, snapshot.head)) changed.push({ pr: pr.key, verdict: digest.verdict, reasons: digest.reasons });
  }

  const entries = watched.map((pr) => next[pr.key]?.digest ?? recordedEntry(pr.key, trackerPrs[pr.key], order));
  const digest = buildDigest(entries, { order, snapshots, depsMerged, generatedAt: new Date(t).toISOString(), warnings });
  const nextSonar = [...sonarRepos].sort();
  const wrote = !same(next, saved) || !same(nextSonar, savedFile.sonarRepos || []) || !same(recorded, savedFile.recorded || []) || !same(warnings, savedFile.warnings || []);
  if (wrote) {
    writeJson(f.state, { ...savedFile, savedAt: digest.generatedAt, sonarRepos: nextSonar, recorded, warnings: warnings.length ? warnings : undefined, prs: next });
    writeJson(f.digest, digest);
  }
  return { prs, recorded, changed, digest, digestFile: f.digest, rate, wrote };
}

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

/** How long to sleep: the interval, or until the rate limit resets when fewer than `minRateRemaining` points are left. */
export function nextSleepMs(rate, { intervalSec, minRateRemaining }, t) {
  const base = intervalSec * 1000;
  if (!rate || !(rate.remaining < minRateRemaining)) return base;
  const reset = Date.parse(rate.resetAt);
  return Number.isFinite(reset) ? Math.max(base, reset - t + 1000) : base;
}

/**
 * Count one watcher exit by reason (changed, stalled, idle, timeout) in pr-watch-state.json `exits`, which
 * `cost report` reads as the watcher's wakes. Best effort: a failed write never changes the watcher's result.
 */
export function recordExit(stateFile, reason, now = Date.now) {
  try {
    const file = readJsonIfExists(stateFile) || {};
    const exits = { ...(file.exits || {}) };
    exits[reason] = (Number(exits[reason]) || 0) + 1;
    exits.lastAt = new Date(now()).toISOString();
    writeJson(stateFile, { ...file, exits });
  } catch { /* reporting only */ }
}

/**
 * Poll until a watched PR gains an actionable digest line or a subagent stalls. Returns `{code, result}`:
 * code 0 with `{changed: [{pr, verdict, reasons}], digest: <path>, nextMerge}`, `{changed: [], stalled: [...]}`
 * (new agents-health flags, when `health` is given) or `{changed: [], idle: true}`; code 8 with `{timeout: true}`.
 * Idle also when every watched entry is already recorded as merged or closed in the tracker (nothing to query).
 * The first successful poll is checked before any sleep: when a queried PR already has an actionable verdict (a red
 * head, open threads, a conflict, an unreported merge or close, approved and green), it exits at once with
 * `{changed: <every actionable entry>, digest, nextMerge, reason: 'actionable-at-start'}`, so a watcher started after
 * CI or the review finished never takes that state as a quiet baseline. Pending CI alone is not actionable.

 * `warnings` (lines such as stale generated agents) go into every digest it writes.
 * Throws after `maxFailures` consecutive intervals in which a gh call failed.
 */
export async function watch({
  runDir, gh = runGh, now = Date.now, sleep = sleepReal, log = () => {}, config = {},
  intervalSec, maxMinutes = WATCH_DEFAULTS.maxMinutes, maxFailures = WATCH_DEFAULTS.maxFailures,
  noChecksMinutes = WATCH_DEFAULTS.noChecksMinutes, health = null, warnings = [],
}) {
  const cfg = prWatchConfig(config.prWatch);
  const interval = intervalSec ?? cfg.intervalSec;
  const stateFile = files(runDir).state;
  const start = now();
  const deadline = start + maxMinutes * 60000;
  let failures = 0;
  let first = true;
  const exit = (reason, r) => { recordExit(stateFile, reason, now); return r; };
  for (;;) {
    const stalled = checkStalls(health, stateFile, now, log);
    if (stalled) return exit('stalled', { code: 0, result: { changed: [], stalled } });
    let poll = null;
    try {
      poll = await pollOnce({ runDir, gh, now, config, noChecksMinutes, warnings });
      failures = 0;
    } catch (err) {
      failures += 1;
      const msg = String(err.stderr || err.message).split('\n')[0];
      if (failures >= maxFailures) throw new Error(`gh failed ${failures} times in a row; last error: ${msg}`, { cause: err });
      log(`gh failed (${failures}/${maxFailures}), retrying next interval: ${msg}`);
    }
    // Nothing left to query (every entry reported, or recorded as merged or closed in the tracker): idle.
    if (poll && !poll.prs.length) return exit('idle', { code: 0, result: { changed: [], idle: true } });
    if (poll && first) {
      first = false;
      const atStart = actionableEntries(poll.digest).filter((c) => !poll.recorded.includes(c.pr));
      if (atStart.length) {
        return exit('actionable-at-start', { code: 0, result: { changed: atStart, digest: poll.digestFile, nextMerge: poll.digest.nextMerge, reason: 'actionable-at-start' } });
      }
    }
    if (poll?.changed.length) return exit('changed', { code: 0, result: { changed: poll.changed, digest: poll.digestFile, nextMerge: poll.digest.nextMerge } });
    if (now() >= deadline) return exit('timeout', { code: EXIT_TIMEOUT, result: { timeout: true } });
    const ms = nextSleepMs(poll?.rate, { intervalSec: interval, minRateRemaining: cfg.minRateRemaining }, now());
    if (ms > interval * 1000) log(`GraphQL rate limit low (${poll.rate.remaining} left), next poll after the reset at ${poll.rate.resetAt}`);
    await sleep(Math.min(ms, Math.max(interval * 1000, deadline - now())));
  }
}
