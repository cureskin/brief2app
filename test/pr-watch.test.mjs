import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { watchedPrs, fingerprint, diffFingerprint, markNoChecks, watch, checksDone, checkStalls, dropKnownHead, plainText, replyTarget, EXIT_TIMEOUT } from '../lib/pr-watch.mjs';
import { tmpProject, cli, FIX } from './helpers.mjs';

const tmpRun = (t, tracker) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-watch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'artifacts'));
  if (tracker) fs.writeFileSync(path.join(dir, 'artifacts', 'pr-tracker.json'), JSON.stringify(tracker));
  return dir;
};
const stateOf = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'artifacts', 'pr-watch-state.json'), 'utf8'));

/** Fake gh: PR views per `<repo>#<n>`, comment ids per endpoint; records every call. */
function fakeGh(world) {
  const calls = [];
  const fn = (args) => {
    calls.push(args);
    if (world.fail?.()) throw Object.assign(new Error('gh: HTTP 502'), { stderr: 'HTTP 502: Bad Gateway\nmore' });
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify(world.views[`${args[4]}#${args[2]}`]);
    if (args[0] === 'api') {
      assert.deepEqual(args.slice(1, 3), ['--method', 'GET']);
      return (world.comments[args[4]] || []).join('\n');
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  fn.calls = calls;
  return fn;
}
const fakeClock = () => {
  let t = Date.parse('2026-12-06T00:00:00Z');
  return { now: () => t, sleep: async (ms) => { t += ms; } };
};
const view = (over = {}) => ({
  state: 'OPEN', headRefOid: 'aaa', mergeable: 'MERGEABLE', mergedAt: null, closedAt: null,
  latestReviews: [{ id: 'PRR_1', state: 'COMMENTED', commit: { oid: 'aaa' } }],
  statusCheckRollup: [{ name: 'ci', status: 'IN_PROGRESS', conclusion: '' }, { context: 'sonar', state: 'PENDING' }],
  ...over,
});

test('watchedPrs takes open or unreported entries, nested or flat, and skips bad keys', () => {
  const prs = {
    'o/api#1': { state: 'open' },
    'o/api#2': { state: 'merged', reported: true },
    'o/ui#3': { state: 'merged', reported: false },
    'o/ui#4': { state: 'closed' },
    'not-a-key': { state: 'open' },
    'o/ui#5': null,
  };
  const keys = (x) => watchedPrs(x).map((p) => p.key);
  assert.deepEqual(keys({ checkedAt: null, prs }), ['o/api#1', 'o/ui#3', 'o/ui#4']);
  assert.deepEqual(keys(prs), ['o/api#1', 'o/ui#3', 'o/ui#4']);
  assert.deepEqual(watchedPrs({ prs })[0], { key: 'o/api#1', repo: 'o/api', number: 1 });
  assert.deepEqual(watchedPrs(null), []);
});

test('fingerprint reads state, head, checks, reviews and newest comment ids with GET-only calls', async () => {
  const gh = fakeGh({ views: { 'o/api#7': view() }, comments: { 'repos/o/api/issues/7/comments': [11, 40, 12], 'repos/o/api/pulls/7/comments': [] } });
  const fp = await fingerprint({ repo: 'o/api', number: 7 }, gh);
  assert.deepEqual(fp, {
    state: 'OPEN', head: 'aaa', mergeable: 'MERGEABLE', mergedAt: null, closedAt: null,
    checks: ['ci|IN_PROGRESS|', 'sonar|PENDING|'], reviews: ['PRR_1|COMMENTED|aaa'], issueCommentId: 40, reviewCommentId: 0,
  });
  assert.deepEqual(gh.calls[0], ['pr', 'view', '7', '--repo', 'o/api', '--json', 'state,headRefOid,mergeable,mergedAt,closedAt,latestReviews,statusCheckRollup']);
  const sparse = await fingerprint({ repo: 'o/api', number: 8 }, fakeGh({ views: { 'o/api#8': { latestReviews: [{}], statusCheckRollup: [{}] } }, comments: {} }));
  assert.deepEqual([sparse.state, sparse.checks, sparse.reviews], [null, ['||'], ['||']]);
});

test('diffFingerprint names changed fields and treats mergeable UNKNOWN as unchanged', () => {
  const base = { state: 'OPEN', head: 'a', mergeable: 'MERGEABLE', mergedAt: null, closedAt: null, checks: ['ci|COMPLETED|SUCCESS'], reviews: [], issueCommentId: 1, reviewCommentId: 0 };
  assert.deepEqual(diffFingerprint(undefined, base), { fields: [], save: base });
  assert.deepEqual(diffFingerprint(base, { ...base }).fields, []);
  const moved = diffFingerprint(base, { ...base, head: 'b', checks: [], reviewCommentId: 9 });
  assert.deepEqual(moved.fields, ['head', 'reviewCommentId'], 'checks emptied by a new head is not a change of its own');
  const unknown = diffFingerprint(base, { ...base, mergeable: 'UNKNOWN' });
  assert.deepEqual([unknown.fields, unknown.save.mergeable], [[], 'MERGEABLE']);
  assert.equal(diffFingerprint(undefined, { ...base, mergeable: 'UNKNOWN' }).save.mergeable, null);
  assert.deepEqual(diffFingerprint(base, { ...base, mergeable: 'CONFLICTING' }).fields, ['mergeable']);
  assert.deepEqual(diffFingerprint({ ...base, mergeable: null }, { ...base, mergeable: 'CONFLICTING' }).fields, ['mergeable']);
  assert.deepEqual(diffFingerprint({ ...base, mergeable: null }, base).fields, []);
  assert.deepEqual(diffFingerprint({ ...base, mergeable: 'CONFLICTING' }, base).fields, ['mergeable']);
  assert.deepEqual(diffFingerprint(base, { ...base, state: 'MERGED', mergedAt: 'x' }).fields, ['state', 'mergedAt']);
});

test('watch saves a baseline, keeps polling, and exits with the changed PR and fields', async (t) => {
  const dir = tmpRun(t, { prs: { 'o/api#1': { state: 'open' }, 'o/ui#2': { state: 'open' } } });
  const world = { views: { 'o/api#1': view(), 'o/ui#2': view({ headRefOid: 'u1' }) }, comments: {} };
  const gh = fakeGh(world);
  const clock = fakeClock();
  let polls = 0;
  const sleep = async (ms) => {
    polls += 1;
    if (polls === 2) world.comments['repos/o/ui/pulls/2/comments'] = [77];
    await clock.sleep(ms);
  };
  const r = await watch({ runDir: dir, gh, now: clock.now, sleep, intervalSec: 60 });
  assert.deepEqual(r, { code: 0, result: { changed: [{ pr: 'o/ui#2', fields: ['reviewCommentId'] }] } });
  assert.equal(stateOf(dir).prs['o/ui#2'].reviewCommentId, 77);
  assert.equal(polls, 2);
  assert.ok(gh.calls.every((a) => a[0] === 'pr' ? a[1] === 'view' : a[2] === 'GET'));
  // A restart compares with the saved state: nothing changed, so it times out.
  const again = await watch({ runDir: dir, gh, now: clock.now, sleep: clock.sleep, intervalSec: 60, maxMinutes: 3 });
  assert.deepEqual(again, { code: EXIT_TIMEOUT, result: { timeout: true } });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'artifacts', 'pr-tracker.json'), 'utf8')), { prs: { 'o/api#1': { state: 'open' }, 'o/ui#2': { state: 'open' } } });
});

test('markNoChecks reports an open head without check runs once, after the grace time', () => {
  const fp = (head, checks = []) => ({ state: 'OPEN', head, checks });
  const step = (prev, next, t) => { const fields = []; markNoChecks(prev, next, fields, t, 300000); return { fields, next }; };
  const a = step(undefined, fp('h1'), 0);
  assert.deepEqual([a.fields, a.next.noChecksSince, a.next.noChecksReported], [[], 0, false]);
  const b = step(a.next, fp('h1'), 300000);
  assert.deepEqual([b.fields, b.next.noChecksReported], [['noChecks'], true]);
  assert.deepEqual(step(b.next, fp('h1'), 900000).fields, []);
  const pushed = step(b.next, fp('h2'), 900000);
  assert.deepEqual([pushed.fields, pushed.next.noChecksSince], [[], 900000]);
  const withChecks = fp('h2', ['ci|QUEUED|']);
  assert.deepEqual([step(pushed.next, withChecks, 2e6).fields, withChecks.noChecksSince], [[], undefined]);
  assert.deepEqual(step(undefined, { state: 'MERGED', head: 'h', checks: [] }, 1e9).fields, []);
});

test('watch wakes when CI never starts on an open head', async (t) => {
  const dir = tmpRun(t, { prs: { 'o/api#1': { state: 'open' } } });
  const clock = fakeClock();
  const gh = fakeGh({ views: { 'o/api#1': view({ statusCheckRollup: [] }) }, comments: {} });
  const r = await watch({ runDir: dir, gh, now: clock.now, sleep: clock.sleep, intervalSec: 120 });
  assert.deepEqual(r.result, { changed: [{ pr: 'o/api#1', fields: ['noChecks'] }] });
  assert.equal(clock.now() - Date.parse('2026-12-06T00:00:00Z'), 360000);
});

test('watch is idle when nothing is tracked or every entry is reported', async (t) => {
  const none = tmpRun(t);
  assert.deepEqual(await watch({ runDir: none, gh: () => assert.fail('no gh call'), sleep: async () => {} }), { code: 0, result: { changed: [], idle: true } });
  const done = tmpRun(t, { prs: { 'o/api#1': { state: 'merged', reported: true } } });
  assert.deepEqual((await watch({ runDir: done, gh: () => assert.fail('no gh call') })).result, { changed: [], idle: true });
});

test('watch retries transient gh failures and gives up after maxFailures in a row', async (t) => {
  const dir = tmpRun(t, { prs: { 'o/api#1': { state: 'open' } } });
  fs.writeFileSync(path.join(dir, 'artifacts', 'pr-watch-state.json'), JSON.stringify({ prs: { 'o/api#1': { ...(await fingerprint({ repo: 'o/api', number: 1 }, fakeGh({ views: { 'o/api#1': view() }, comments: {} }))) } } }));
  let n = 0;
  const world = { views: { 'o/api#1': view({ mergeable: 'CONFLICTING' }) }, comments: {}, fail: () => ++n <= 2 };
  const logs = [];
  const clock = fakeClock();
  const r = await watch({ runDir: dir, gh: fakeGh(world), now: clock.now, sleep: clock.sleep, log: (m) => logs.push(m), maxFailures: 3 });
  assert.deepEqual(r.result, { changed: [{ pr: 'o/api#1', fields: ['mergeable'] }] });
  assert.equal(logs.length, 2);
  assert.match(logs[0], /gh failed \(1\/3\).*HTTP 502: Bad Gateway$/);

  const down = { views: {}, comments: {}, fail: () => true };
  await assert.rejects(watch({ runDir: dir, gh: fakeGh(down), now: clock.now, sleep: clock.sleep, maxFailures: 2 }), /gh failed 2 times in a row; last error: HTTP 502/);
});

test('watch-prs CLI: idle with an empty tracker, usage errors for bad options', (t) => {
  const dir = tmpProject(t);
  const run = cli(dir, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(run.code, 0, run.stderr);
  const { runId, runDir } = run.json;
  fs.writeFileSync(path.join(runDir, 'artifacts', 'pr-tracker.json'), JSON.stringify({ checkedAt: null, prs: {} }));
  const r = cli(dir, ['watch-prs', runId]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json, { changed: [], idle: true });
  const bad = cli(dir, ['watch-prs', runId, '--interval-sec', '0']);
  assert.equal(bad.code, 64);
  assert.match(bad.stderr, /usage: watch-prs <runId>/);
});

test('diffFingerprint: checks count only once every check of the head has completed', () => {
  const base = { state: 'OPEN', head: 'a', mergeable: 'MERGEABLE', mergedAt: null, closedAt: null, checks: ['build|QUEUED|', 'sonar|PENDING|'], reviews: [], issueCommentId: 1, reviewCommentId: 0 };
  const progress = diffFingerprint(base, { ...base, checks: ['build|IN_PROGRESS|', 'sonar|PENDING|'] });
  assert.deepEqual(progress.fields, [], 'a check progressing is not actionable');
  const oneDone = diffFingerprint(progress.save, { ...base, checks: ['build|COMPLETED|SUCCESS', 'sonar|PENDING|'] });
  assert.deepEqual(oneDone.fields, [], 'one check finishing while another runs is not actionable');
  const allDone = diffFingerprint(oneDone.save, { ...base, checks: ['build|COMPLETED|SUCCESS', 'sonar|SUCCESS|'] });
  assert.deepEqual(allDone.fields, ['checks'], 'every check of the head completed');
  assert.deepEqual(diffFingerprint(allDone.save, { ...base, checks: ['build|COMPLETED|FAILURE', 'sonar|SUCCESS|'] }).fields, ['checks'], 'a re-run finished with another result');
  assert.equal(checksDone([]), false);
  assert.equal(checksDone(['x||']), false);
  assert.equal(checksDone(['x|COMPLETED|SUCCESS', 'y|FAILURE|']), true);
});

test('watch exits once with a stall from the health check, then not again for the same stall', async (t) => {
  const dir = tmpRun(t, { prs: { 'o/api#1': { state: 'open' } } });
  const gh = fakeGh({ views: { 'o/api#1': view() }, comments: {} });
  const clock = fakeClock();
  let flagged = [];
  const health = () => ({ flagged });
  flagged = [{ agentId: 'a1', reasons: ['pollingLoop'] }];
  const r = await watch({ runDir: dir, gh, now: clock.now, sleep: clock.sleep, health, maxMinutes: 3 });
  assert.deepEqual(r, { code: 0, result: { changed: [], stalled: [{ agentId: 'a1', reasons: ['pollingLoop'] }] } });
  assert.deepEqual(stateOf(dir).stalls, ['a1:pollingLoop']);
  const again = await watch({ runDir: dir, gh, now: clock.now, sleep: clock.sleep, health, maxMinutes: 3 });
  assert.equal(again.code, EXIT_TIMEOUT, 'the same stall is reported once');
  assert.deepEqual(stateOf(dir).stalls, ['a1:pollingLoop'], 'PR polling keeps the stall keys');
  flagged = [{ agentId: 'a1', reasons: ['pollingLoop'] }, { agentId: 'a2', reasons: ['idle'] }];
  const second = await watch({ runDir: dir, gh, now: clock.now, sleep: clock.sleep, health, maxMinutes: 3 });
  assert.deepEqual(second.result.stalled.map((f) => f.agentId), ['a2'], 'only the new stall');
  const logs = [];
  assert.equal(checkStalls(() => { throw new Error('boom\nmore'); }, path.join(dir, 'artifacts', 'pr-watch-state.json'), clock.now, (m) => logs.push(m)), null);
  assert.deepEqual(logs, ['agents-health failed, skipped: boom']);
  assert.equal(checkStalls(null, 'unused'), null);
});

test('a head the orchestrator recorded in the tracker does not wake the watcher; other changes still do', async (t) => {
  assert.deepEqual(dropKnownHead(['head', 'reviewCommentId'], { head: 'bbbbbbbbbb' }, 'bbbbbbb'), ['reviewCommentId']);
  assert.deepEqual(dropKnownHead(['head'], { head: 'bbbbbbbbbb' }, 'ccccccc'), ['head'], 'another head');
  assert.deepEqual(dropKnownHead(['head'], { head: 'bbbbbbbbbb' }, 'bbb'), ['head'], 'too short to tell');
  assert.deepEqual(dropKnownHead(['checks'], { head: 'b' }, undefined), ['checks']);
  assert.deepEqual(watchedPrs({ prs: { 'o/api#1': { state: 'open', headSha: 'abc1234' } } })[0], { key: 'o/api#1', repo: 'o/api', number: 1, headSha: 'abc1234' });

  const dir = tmpRun(t, { prs: { 'o/api#1': { state: 'open', headSha: 'bbbbbbb' } } });
  const world = { views: { 'o/api#1': view({ headRefOid: 'aaaaaaaaaa' }) }, comments: {} };
  const clock = fakeClock();
  let polls = 0;
  const sleep = async (ms) => {
    polls += 1;
    if (polls === 1) world.views['o/api#1'] = view({ headRefOid: 'bbbbbbbbbb' });
    if (polls === 3) world.comments['repos/o/api/issues/1/comments'] = [5];
    await clock.sleep(ms);
  };
  const r = await watch({ runDir: dir, gh: fakeGh(world), now: clock.now, sleep, intervalSec: 60 });
  assert.deepEqual(r.result, { changed: [{ pr: 'o/api#1', fields: ['issueCommentId'] }] }, 'the recorded push alone did not wake it');
  assert.equal(stateOf(dir).prs['o/api#1'].head, 'bbbbbbbbbb');
  assert.equal(polls, 3);
});

const reviewComment = (id, body, login = 'review-bot', inReplyTo = null) => ({ id, body, user: { login }, in_reply_to_id: inReplyTo });
const target = (title, comments) => replyTarget({ kind: 'Bug', title }, comments, { issueCommentId: 900, selfLogin: 'run-agent' });

test('plainText drops tags, quotes, backticks and asterisks, lowercases and collapses whitespace', () => {
  assert.equal(plainText('**Bug:** <code>`fooBar`</code>  is\n "never"   read'), 'bug: foobar is never read');
  assert.equal(plainText(undefined), '');
});

test('replyTarget names the inline thread root that carries a bot finding title', () => {
  const comments = [
    reviewComment(11, 'Unrelated nit'),
    reviewComment(12, '<b>Bug:</b> **`retryCount` is never   reset** after a\nsuccessful call'),
  ];
  assert.equal(target('retryCount is never reset', comments), 'thread 12');
  assert.equal(target('"RetryCount" is NEVER reset', comments), 'thread 12', 'case, quotes and spacing ignored');
});

test('replyTarget falls back to the PR-level comment when no inline comment matches', () => {
  assert.equal(target('Missing timeout on fetch', [reviewComment(11, 'Unrelated nit')]), 'no thread, PR-level comment 900');
  assert.equal(target('', [reviewComment(11, 'anything')]), 'no thread, PR-level comment 900', 'an empty title matches nothing');
  assert.equal(replyTarget({ title: 'x' }, undefined, { issueCommentId: 5 }), 'no thread, PR-level comment 5');
});

test('replyTarget never picks a reply, or a root written by the agent itself, as the thread', () => {
  const comments = [
    reviewComment(21, '"retryCount is never reset" Fixed in abc1234: reset on success', 'run-agent', null),
    reviewComment(22, '"retryCount is never reset" Fixed in abc1234: reset on success', 'run-agent', 20),
    reviewComment(23, 'Agreed: retryCount is never reset', 'review-bot', 20),
  ];
  assert.equal(target('retryCount is never reset', comments), 'no thread, PR-level comment 900');
  assert.equal(target('retryCount is never reset', [...comments, reviewComment(20, 'Bug: retryCount is never reset')]), 'thread 20');
});
