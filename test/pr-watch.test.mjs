import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  watchedPrs, fingerprint, watch, pollOnce, checkStalls, dropKnownHead, isActionableChange, noChecksSince, nextSleepMs,
  plainText, replyTarget, EXIT_TIMEOUT, WATCH_DEFAULTS, recordedState, trackerState,
} from '../lib/core/delivery/pr-watch.mjs';
import { tmpProject, cli, FIX } from './helpers.mjs';

const tmpRun = (t, tracker, order) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-watch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'artifacts'));
  if (tracker) fs.writeFileSync(path.join(dir, 'artifacts', 'pr-tracker.json'), JSON.stringify(tracker));
  if (order) fs.writeFileSync(path.join(dir, 'artifacts', 'merge-order.json'), JSON.stringify(order));
  return dir;
};
const artifact = (dir, name) => path.join(dir, 'artifacts', name);
const stateOf = (dir) => JSON.parse(fs.readFileSync(artifact(dir, 'pr-watch-state.json'), 'utf8'));
const mtime = (file) => fs.statSync(file).mtimeMs;
const gql = (name) => JSON.parse(fs.readFileSync(path.join(FIX, 'graphql', name), 'utf8'));
const config = { prWatch: { selfLogin: 'run-agent', reviewBots: [{ login: 'review-bot[bot]', summaryMarker: '<b>Code Review</b>' }] } };

/** Fake gh: a GraphQL response per `<owner>/<name>#<number>`, run attempts per run id; records every call. */
function fakeGh(world) {
  const calls = [];
  const fn = (args) => {
    calls.push(args);
    if (world.fail?.()) throw Object.assign(new Error('gh: HTTP 502'), { stderr: 'HTTP 502: Bad Gateway\nmore' });
    const val = (k) => args.find((a) => a.startsWith(`${k}=`))?.slice(k.length + 1);
    if (args[0] === 'api' && args[1] === 'graphql') {
      assert.doesNotMatch(val('query'), /mutation/i);
      const res = world.prs[`${val('owner')}/${val('name')}#${val('number')}`];
      if (!res) throw new Error('not found');
      return JSON.stringify(typeof res === 'function' ? res() : res);
    }
    if (args[0] === 'run' && args[1] === 'view') {
      assert.deepEqual(args.slice(3), ['--repo', args[4], '--json', 'attempt']);
      return JSON.stringify({ attempt: world.attempts?.[args[2]] ?? 1 });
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
const pr = (name, mutate) => {
  const res = gql(name);
  if (mutate) mutate(res.data.repository.pullRequest);
  return res;
};
/** open-green without an approval: a WAIT entry, so a watcher started on it keeps waiting. */
const unapproved = () => pr('open-green.json', (n) => { n.reviewDecision = 'REVIEW_REQUIRED'; });
const graphqlCalls = (gh) => gh.calls.filter((a) => a[0] === 'api' && a[1] === 'graphql').length;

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
  assert.deepEqual(watchedPrs({ prs: { 'o/api#1': { state: 'open', headSha: 'abc1234' } } })[0], { key: 'o/api#1', repo: 'o/api', number: 1, headSha: 'abc1234' });
  assert.deepEqual(watchedPrs(null), []);
});

test('fingerprint reads one PR with one GraphQL query', async () => {
  const gh = fakeGh({ prs: { 'example-org/api#7': gql('open-green.json') } });
  const r = await fingerprint({ repo: 'example-org/api', number: 7 }, gh);
  assert.equal(gh.calls.length, 1);
  assert.deepEqual(gh.calls[0].slice(0, 2), ['api', 'graphql']);
  assert.equal(r.snapshot.head, '1111111111111111111111111111111111111111');
  assert.deepEqual(r.rate, { cost: 4, remaining: 4990, resetAt: '2026-12-06T01:00:00Z' });
});

test('one poll of N PRs makes N GraphQL calls; an unchanged second poll writes nothing and wakes nobody', async (t) => {
  const tracker = { prs: { 'example-org/api#1': { state: 'open' }, 'example-org/api#2': { state: 'open' }, 'example-org/ui#3': { state: 'open' } } };
  const dir = tmpRun(t, tracker);
  const world = { prs: { 'example-org/api#1': gql('open-green.json'), 'example-org/api#2': gql('threads.json'), 'example-org/ui#3': gql('sonar-pending.json') } };
  const gh = fakeGh(world);
  const clock = fakeClock();
  const first = await pollOnce({ runDir: dir, gh, now: clock.now, config });
  assert.equal(graphqlCalls(gh), 3);
  assert.equal(gh.calls.length, 3, 'no other gh call');
  assert.deepEqual([first.wrote, first.changed], [true, []], 'the first sight is the baseline');
  const digest = JSON.parse(fs.readFileSync(artifact(dir, 'pr-digest.json'), 'utf8'));
  assert.deepEqual(digest.prs.map((p) => [p.key, p.verdict]), [['example-org/api#1', 'MERGE'], ['example-org/api#2', 'ROUTE'], ['example-org/ui#3', 'WAIT']]);
  assert.deepEqual(digest.nextMerge, ['example-org/api#1']);
  const saved = stateOf(dir).prs['example-org/api#1'];
  assert.match(saved.hash, /^[0-9a-f]{64}$/);
  assert.equal(saved.digestLine, 'MERGE approved; checks: 2/2 green; sonar: quality gate passed, 0 new issues; deps merged: none');
  assert.deepEqual(stateOf(dir).sonarRepos, ['example-org/api', 'example-org/ui']);
  const before = [mtime(artifact(dir, 'pr-watch-state.json')), mtime(artifact(dir, 'pr-digest.json'))];
  await clock.sleep(60000);
  const second = await pollOnce({ runDir: dir, gh, now: clock.now, config });
  assert.equal(graphqlCalls(gh), 6);
  assert.deepEqual([second.wrote, second.changed], [false, []]);
  assert.deepEqual([mtime(artifact(dir, 'pr-watch-state.json')), mtime(artifact(dir, 'pr-digest.json'))], before);
  assert.deepEqual(await pollOnce({ runDir: tmpRun(t), gh }), { prs: [] });
});

test('watch exits when a PR gains a ROUTE line, with the digest path and NEXT_MERGE', async (t) => {
  const dir = tmpRun(t, { prs: { 'example-org/api#1': { state: 'open' }, 'example-org/ui#2': { state: 'open' } } });
  const world = { prs: { 'example-org/api#1': unapproved(), 'example-org/ui#2': gql('sonar-pending.json') } };
  const clock = fakeClock();
  let polls = 0;
  const sleep = async (ms) => {
    polls += 1;
    if (polls === 2) Object.assign(world.prs, { 'example-org/api#1': gql('open-green.json'), 'example-org/ui#2': gql('sonar-annotation.json') });
    await clock.sleep(ms);
  };
  const r = await watch({ runDir: dir, gh: fakeGh(world), now: clock.now, sleep, config, intervalSec: 60 });
  assert.deepEqual(r, { code: 0, result: {
    changed: [
      { pr: 'example-org/api#1', verdict: 'MERGE', reasons: ['approved', 'checks: 2/2 green', 'sonar: quality gate passed, 0 new issues', 'deps merged: none'] },
      { pr: 'example-org/ui#2', verdict: 'ROUTE', reasons: ['sonar: 1 new issues'] },
    ],
    digest: artifact(dir, 'pr-digest.json'),
    nextMerge: ['example-org/api#1'],
  } });
  assert.equal(polls, 2);
  // A restart with nothing changed still exits at once: both PRs need action, so the saved state is no quiet baseline.
  const again = await watch({ runDir: dir, gh: fakeGh(world), now: clock.now, sleep: () => assert.fail('no sleep'), config, intervalSec: 60, maxMinutes: 3 });
  assert.equal(again.result.reason, 'actionable-at-start');
  assert.deepEqual(again.result.changed.map((c) => `${c.pr} ${c.verdict}`), ['example-org/api#1 MERGE', 'example-org/ui#2 ROUTE']);
});

test('moving into WAIT never wakes; coming back to ROUTE does', async (t) => {
  const tracker = { prs: { 'example-org/api#1': { state: 'open' } } };
  const dir = tmpRun(t, tracker);
  const world = { prs: { 'example-org/api#1': gql('threads.json') } };
  const gh = fakeGh(world);
  const clock = fakeClock();
  await pollOnce({ runDir: dir, gh, now: clock.now, config });
  fs.writeFileSync(artifact(dir, 'pr-tracker.json'), JSON.stringify({ prs: { 'example-org/api#1': { state: 'open', fixing: { since: 'now', items: [302] } } } }));
  const fixing = await pollOnce({ runDir: dir, gh, now: clock.now, config });
  assert.deepEqual([fixing.changed, fixing.wrote, fixing.digest.prs[0].reasons], [[], true, ['fix round running']]);
  fs.writeFileSync(artifact(dir, 'pr-tracker.json'), JSON.stringify(tracker));
  const back = await pollOnce({ runDir: dir, gh, now: clock.now, config });
  assert.deepEqual(back.changed, [{ pr: 'example-org/api#1', verdict: 'ROUTE', reasons: ['threads: 3 unanswered', 'bot findings: 1 open'] }]);
});

test('an infra flake reads the run attempt once per check run and wakes with RERUN', async (t) => {
  const dir = tmpRun(t, { prs: { 'example-org/api#1': { state: 'open' } } });
  const world = { prs: { 'example-org/api#1': gql('sonar-pending.json') }, attempts: { 9001: 2 } };
  const gh = fakeGh(world);
  const clock = fakeClock();
  await pollOnce({ runDir: dir, gh, now: clock.now, config });
  world.prs['example-org/api#1'] = gql('infra-flake.json');
  const r = await pollOnce({ runDir: dir, gh, now: clock.now, config });
  assert.deepEqual(r.changed, [{ pr: 'example-org/api#1', verdict: 'RERUN', reasons: ['infra flake: ci / test failed in Setup Node, attempt 2'] }]);
  assert.deepEqual(stateOf(dir).prs['example-org/api#1'].attempts, { 5001: 2 });
  fs.writeFileSync(artifact(dir, 'merge-order.json'), JSON.stringify({ prs: { 'example-org/api#1': { agent: 'api-developer' } } }));
  await pollOnce({ runDir: dir, gh, now: clock.now, config });
  assert.equal(gh.calls.filter((a) => a[0] === 'run').length, 1, 'the cached attempt is reused when only the context changed');
  world.attempts[9001] = 3;
  world.prs['example-org/api#1'] = pr('infra-flake.json', (n) => { n.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0].databaseId = 5009; });
  const third = await pollOnce({ runDir: dir, gh, now: clock.now, config });
  assert.deepEqual([third.changed, third.digest.prs[0].reasons], [[], ['infra flake, rerun twice: for the human (ci / test failed in Setup Node)']]);
  assert.equal(gh.calls.filter((a) => a[0] === 'run').length, 2);
});

test('a new head the tracker already records does not wake by itself; a new reason does', async (t) => {
  assert.equal(dropKnownHead('bbbbbbbbbb', 'bbbbbbb'), true);
  assert.equal(dropKnownHead('bbbbbbbbbb', 'ccccccc'), false, 'another head');
  assert.equal(dropKnownHead('bbbbbbbbbb', 'bbb'), false, 'too short to tell');
  assert.equal(dropKnownHead('bbbbbbbbbb', undefined), false);
  const route = { verdict: 'ROUTE', head: 'aaaaaaa', reasons: ['threads: 1 unanswered'] };
  assert.equal(isActionableChange(undefined, route), false, 'baseline');
  assert.equal(isActionableChange(route, { ...route, verdict: 'WAIT' }), false);
  assert.equal(isActionableChange({ ...route, verdict: 'WAIT' }, route), true);
  assert.equal(isActionableChange(route, { ...route, reasons: ['threads: 2 unanswered'] }), true);
  assert.equal(isActionableChange(route, { ...route, head: 'bbbbbbb' }), true);
  assert.equal(isActionableChange(route, { ...route, head: 'bbbbbbb' }, 'bbbbbbb1', 'bbbbbbb2bbbb'), true, 'another recorded head');
  assert.equal(isActionableChange(route, { ...route, head: 'bbbbbbb' }, 'bbbbbbb2', 'bbbbbbb2bbbb'), false);
  assert.equal(isActionableChange(route, route), false);

  const dir = tmpRun(t, { prs: { 'example-org/api#1': { state: 'open', headSha: '3333333' } } });
  const world = { prs: { 'example-org/api#1': gql('threads.json') } };
  const gh = fakeGh(world);
  const poll = async () => (await pollOnce({ runDir: dir, gh, config })).changed;
  assert.deepEqual(await poll(), [], 'baseline');
  world.prs['example-org/api#1'] = pr('threads.json', (n) => { n.headRefOid = '3333333333333333333333333333333333333333'; });
  assert.deepEqual(await poll(), [], 'the recorded push alone does not wake it');
  assert.deepEqual(await poll(), []);
  world.prs['example-org/api#1'] = pr('threads.json', (n) => { n.headRefOid = '3333333333333333333333333333333333333333'; const t = n.reviewThreads.nodes[2]; t.root.totalCount = 1; t.last.nodes = t.root.nodes; });
  assert.deepEqual(await poll(), [{ pr: 'example-org/api#1', verdict: 'ROUTE', reasons: ['threads: 4 unanswered', 'bot findings: 1 open'] }]);
});

test('watch wakes when CI never starts on an open head', async (t) => {
  const dir = tmpRun(t, { prs: { 'example-org/api#1': { state: 'open' } } });
  const clock = fakeClock();
  const gh = fakeGh({ prs: { 'example-org/api#1': pr('open-green.json', (n) => { n.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = []; }) } });
  const r = await watch({ runDir: dir, gh, now: clock.now, sleep: clock.sleep, config, intervalSec: 120 });
  assert.deepEqual(r.result.changed, [{ pr: 'example-org/api#1', verdict: 'ROUTE', reasons: ['CI did not start'] }]);
  assert.equal(clock.now() - Date.parse('2026-12-06T00:00:00Z'), 360000);
  assert.equal(noChecksSince(undefined, { state: 'MERGED', checks: [] }, 5), null);
  assert.equal(noChecksSince({ snapshot: { head: 'a' }, noChecksSince: 1 }, { state: 'OPEN', head: 'b', checks: [] }, 5), 5, 'a new head restarts the grace');
});

test('merged PRs wake once with MERGED and let a dependent PR merge', async (t) => {
  const order = { order: ['example-org/api#1', 'example-org/api#2'], prs: { 'example-org/api#2': { dependsOn: ['example-org/api#1'] } } };
  const dir = tmpRun(t, { prs: { 'example-org/api#1': { state: 'open' }, 'example-org/api#2': { state: 'open' } } }, order);
  const world = { prs: { 'example-org/api#1': gql('open-green.json'), 'example-org/api#2': gql('open-green.json') } };
  const gh = fakeGh(world);
  const first = await pollOnce({ runDir: dir, gh, config });
  assert.deepEqual(first.digest.prs.map((p) => `${p.key} ${p.verdict} ${p.reasons.join('; ')}`), [
    'example-org/api#1 MERGE approved; checks: 2/2 green; sonar: quality gate passed, 0 new issues; deps merged: none',
    'example-org/api#2 WAIT deps open: example-org/api#1',
  ]);
  world.prs['example-org/api#1'] = gql('merged.json');
  const merged = await pollOnce({ runDir: dir, gh, config });
  assert.deepEqual(merged.changed.map((c) => `${c.pr} ${c.verdict}`), ['example-org/api#1 MERGED', 'example-org/api#2 MERGE']);
  assert.deepEqual(merged.digest.nextMerge, ['example-org/api#2']);
});

test('nextSleepMs waits for the rate-limit reset when few points are left', () => {
  const t = Date.parse('2026-12-06T00:00:00Z');
  const opts = { intervalSec: 120, minRateRemaining: 100 };
  assert.equal(nextSleepMs(null, opts, t), 120000);
  assert.equal(nextSleepMs({ remaining: 500, resetAt: '2026-12-06T01:00:00Z' }, opts, t), 120000);
  assert.equal(nextSleepMs({ remaining: 50, resetAt: '2026-12-06T01:00:00Z' }, opts, t), 3601000);
  assert.equal(nextSleepMs({ remaining: 50, resetAt: '2026-12-06T00:00:30Z' }, opts, t), 120000, 'never shorter than the interval');
  assert.equal(nextSleepMs({ remaining: 50, resetAt: 'bad' }, opts, t), 120000);
});

test('watch backs off until the rate limit resets, within its time limit', async (t) => {
  const dir = tmpRun(t, { prs: { 'example-org/api#1': { state: 'open' } } });
  const low = unapproved();
  low.data.rateLimit = { cost: 4, remaining: 10, resetAt: '2026-12-06T00:30:00Z' };
  const clock = fakeClock();
  const sleeps = [];
  const logs = [];
  const r = await watch({ runDir: dir, gh: fakeGh({ prs: { 'example-org/api#1': low } }), now: clock.now, sleep: async (ms) => { sleeps.push(ms); await clock.sleep(ms); }, log: (m) => logs.push(m), config, intervalSec: 60, maxMinutes: 20 });
  assert.equal(r.code, EXIT_TIMEOUT);
  assert.deepEqual(sleeps, [1200000], 'the wait for the reset is cut at the time limit');
  assert.match(logs[0], /rate limit low \(10 left\), next poll after the reset at 2026-12-06T00:30:00Z/);
});

test('watch is idle when nothing is tracked or every entry is reported', async (t) => {
  const none = tmpRun(t);
  assert.deepEqual(await watch({ runDir: none, gh: () => assert.fail('no gh call'), sleep: async () => {} }), { code: 0, result: { changed: [], idle: true } });
  const done = tmpRun(t, { prs: { 'o/api#1': { state: 'merged', reported: true } } });
  assert.deepEqual((await watch({ runDir: done, gh: () => assert.fail('no gh call') })).result, { changed: [], idle: true });
  assert.equal(WATCH_DEFAULTS.intervalSec, 120);
});

test('watch retries transient gh failures and gives up after maxFailures in a row', async (t) => {
  const dir = tmpRun(t, { prs: { 'example-org/api#1': { state: 'open' } } });
  await pollOnce({ runDir: dir, gh: fakeGh({ prs: { 'example-org/api#1': gql('open-green.json') } }), config });
  let n = 0;
  const world = { prs: { 'example-org/api#1': pr('open-green.json', (p) => { p.mergeable = 'CONFLICTING'; }) }, fail: () => ++n <= 2 };
  const logs = [];
  const clock = fakeClock();
  const r = await watch({ runDir: dir, gh: fakeGh(world), now: clock.now, sleep: clock.sleep, log: (m) => logs.push(m), config, maxFailures: 3 });
  assert.deepEqual(r.result.changed, [{ pr: 'example-org/api#1', verdict: 'ROUTE', reasons: ['conflict'] }]);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /gh failed \(1\/3\).*HTTP 502: Bad Gateway$/);

  const down = { prs: {}, fail: () => true };
  await assert.rejects(watch({ runDir: dir, gh: fakeGh(down), now: clock.now, sleep: clock.sleep, maxFailures: 2 }), /gh failed 2 times in a row; last error: HTTP 502/);
});

/** Start a watcher on one tracked PR whose GraphQL answer is `res`; a sleep fails the test unless `waits` allows it. */
async function watchAtStart(t, res, { waits = false, tracker = { state: 'open' }, baseline = false } = {}) {
  const dir = tmpRun(t, { prs: { 'example-org/api#1': tracker } });
  const gh = fakeGh({ prs: { 'example-org/api#1': res } });
  if (baseline) await pollOnce({ runDir: dir, gh, config });
  const clock = fakeClock();
  let sleeps = 0;
  const sleep = async (ms) => { sleeps += 1; if (!waits) assert.fail('slept before reporting an actionable start'); await clock.sleep(ms); };
  const r = await watch({ runDir: dir, gh, now: clock.now, sleep, config, intervalSec: 60, maxMinutes: 3 });
  return { dir, r, sleeps };
}

test('watch exits at start, before any sleep, when a PR already has a red head', async (t) => {
  const { dir, r } = await watchAtStart(t, gql('test-failure.json'));
  assert.equal(r.code, 0);
  assert.equal(r.result.reason, 'actionable-at-start');
  assert.deepEqual(r.result.changed.map((c) => c.verdict), ['ROUTE']);
  assert.match(r.result.changed[0].reasons.join('; '), /failed: .*\(root-cause fix\)/);
  assert.deepEqual([r.result.digest, r.result.nextMerge], [artifact(dir, 'pr-digest.json'), []]);
  assert.equal(stateOf(dir).exits['actionable-at-start'], 1, 'counted as its own exit reason');
});

test('watch exits at start on unanswered review threads, even when the saved state already shows them', async (t) => {
  const { r } = await watchAtStart(t, gql('threads.json'), { baseline: true });
  assert.deepEqual(r.result.changed, [{ pr: 'example-org/api#1', verdict: 'ROUTE', reasons: ['threads: 3 unanswered', 'bot findings: 1 open'] }]);
  assert.equal(r.result.reason, 'actionable-at-start');
});

test('watch exits at start when a PR is approved and green, or merged but not yet recorded in the tracker', async (t) => {
  const green = await watchAtStart(t, gql('open-green.json'));
  assert.deepEqual([green.r.result.changed.map((c) => c.verdict), green.r.result.nextMerge], [['MERGE'], ['example-org/api#1']]);
  const merged = await watchAtStart(t, gql('merged.json'));
  assert.deepEqual(merged.r.result.changed.map((c) => c.verdict), ['MERGED']);
});

test('entries the tracker records as merged or closed are listed from the tracker, with no gh call', async (t) => {
  const tracker = { prs: {
    'example-org/api#1': { state: 'open' },
    'example-org/api#2': { state: 'merged', reported: false, headSha: '2222222abc', developer: 'api-developer' },
    'example-org/ui#3': { state: 'closed' },
    'example-org/ui#4': { state: 'open', mergedAt: '2026-12-06T00:00:00Z' },
  } };
  const dir = tmpRun(t, tracker);
  const gh = fakeGh({ prs: { 'example-org/api#1': unapproved() } });
  const poll = await pollOnce({ runDir: dir, gh, config });
  assert.deepEqual(gh.calls.map((a) => a.find((x) => x.startsWith('number='))), ['number=1'], 'only the open PR is queried');
  assert.deepEqual(poll.recorded, ['example-org/api#2', 'example-org/ui#3', 'example-org/ui#4']);
  assert.deepEqual(poll.changed, []);
  assert.deepEqual(poll.digest.prs.map((p) => `${p.key} ${p.verdict} ${p.head} ${p.reasons.join('; ')}`), [
    'example-org/api#1 WAIT 1111111 no approval',
    'example-org/ui#3 CLOSED null closed without merge (recorded in the tracker)',
    'example-org/api#2 MERGED 2222222 merged (recorded in the tracker)',
    'example-org/ui#4 MERGED null merged (recorded in the tracker)',
  ]);
  assert.equal(poll.digest.prs.find((p) => p.key === 'example-org/api#2').agent, 'api-developer');
  assert.deepEqual(Object.keys(stateOf(dir).prs), ['example-org/api#1']);
  // The watcher neither queries nor wakes on recorded entries: it waits on the open PR.
  const clock = fakeClock();
  const r = await watch({ runDir: dir, gh, now: clock.now, sleep: clock.sleep, config, intervalSec: 60, maxMinutes: 2 });
  assert.equal(r.code, EXIT_TIMEOUT);
  // With only recorded entries left, there is nothing to query: idle, and no gh call.
  const done = tmpRun(t, { prs: { 'example-org/api#2': tracker.prs['example-org/api#2'] } });
  const none = () => assert.fail('no gh call for a recorded merge');
  assert.deepEqual((await watch({ runDir: done, gh: none, sleep: none, config })).result, { changed: [], idle: true });
  const listed = await pollOnce({ runDir: done, gh: none, config });
  assert.deepEqual(listed.digest.prs.map((p) => p.verdict), ['MERGED']);
});

test('tracker states written in upper case by older versions (MERGED, CLOSED, OPEN) count as recorded, with no gh call', async (t) => {
  assert.deepEqual([recordedState({ state: 'MERGED' }), recordedState({ state: 'Closed' }), recordedState({ state: 'OPEN' }), recordedState(null)], ['merged', 'closed', null, null]);
  assert.deepEqual(['MERGED', 'Closed', 'OPEN', undefined].map((state) => trackerState({ state })), ['merged', 'closed', 'open', undefined]);
  const prs = { 'o/api#1': { state: 'OPEN', reported: true }, 'o/api#2': { state: 'MERGED', reported: true }, 'o/ui#3': { state: 'CLOSED', reported: false } };
  assert.deepEqual(watchedPrs({ prs }).map((p) => p.key), ['o/api#1', 'o/ui#3'], 'an open entry is watched whatever its case; a reported MERGED one is not');
  const tracker = { prs: {
    'example-org/api#1': { state: 'OPEN' },
    'example-org/api#2': { state: 'MERGED', reported: false, headSha: '2222222abc' },
    'example-org/ui#3': { state: 'CLOSED' },
  } };
  const dir = tmpRun(t, tracker, { prs: { 'example-org/api#1': { dependsOn: ['example-org/api#2'] } } });
  const gh = fakeGh({ prs: { 'example-org/api#1': unapproved() } });
  const poll = await pollOnce({ runDir: dir, gh, config });
  assert.deepEqual(gh.calls.map((a) => a.find((x) => x.startsWith('number='))), ['number=1'], 'only the open PR is queried');
  assert.deepEqual(poll.recorded, ['example-org/api#2', 'example-org/ui#3']);
  assert.deepEqual(poll.digest.prs.map((p) => `${p.key} ${p.verdict}`), ['example-org/api#1 WAIT', 'example-org/ui#3 CLOSED', 'example-org/api#2 MERGED']);
  assert.doesNotMatch(poll.digest.prs[0].reasons.join(), /deps open/, 'a dependency recorded as MERGED counts as merged');
  const done = tmpRun(t, { prs: { 'example-org/api#2': tracker.prs['example-org/api#2'], 'example-org/ui#3': tracker.prs['example-org/ui#3'] } });
  const none = () => assert.fail('no gh call for an upper-case recorded merge');
  assert.deepEqual((await watch({ runDir: done, gh: none, sleep: none, config })).result, { changed: [], idle: true });
});

test('watch keeps waiting at start when CI is only pending, or a fix round is running', async (t) => {
  const pending = pr('open-green.json', (n) => {
    for (const c of n.commits.nodes[0].commit.statusCheckRollup.contexts.nodes) if (c.__typename === 'CheckRun') Object.assign(c, { status: 'IN_PROGRESS', conclusion: null });
  });
  const running = await watchAtStart(t, pending, { waits: true });
  assert.deepEqual([running.r.code, running.sleeps], [EXIT_TIMEOUT, 3]);
  const fixing = await watchAtStart(t, gql('threads.json'), { waits: true, tracker: { state: 'open', fixing: { since: 'now', items: [302] } } });
  assert.equal(fixing.r.code, EXIT_TIMEOUT);
  const none = await watchAtStart(t, gql('open-green.json'), { tracker: { state: 'merged', reported: true } });
  assert.deepEqual(none.r.result, { changed: [], idle: true }, 'no open PRs: idle as before');
});

test('watch-prs and pr-digest CLI: idle with an empty tracker, usage errors for bad options', (t) => {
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
  const lines = cli(dir, ['pr-digest', runId]);
  assert.equal(lines.code, 0, lines.stderr);
  assert.equal(lines.stdout, 'NEXT_MERGE -\n');
  const json = cli(dir, ['pr-digest', runId, '--json']);
  assert.deepEqual([json.json.prs, json.json.nextMerge], [[], []]);
});

test('watch exits once with a stall from the health check, then not again for the same stall', async (t) => {
  const dir = tmpRun(t, { prs: { 'example-org/api#1': { state: 'open' } } });
  const gh = fakeGh({ prs: { 'example-org/api#1': unapproved() } });
  const clock = fakeClock();
  let flagged = [];
  const health = () => ({ flagged });
  flagged = [{ agentId: 'a1', reasons: ['pollingLoop'] }];
  const r = await watch({ runDir: dir, gh, now: clock.now, sleep: clock.sleep, health, config, maxMinutes: 3 });
  assert.deepEqual(r, { code: 0, result: { changed: [], stalled: [{ agentId: 'a1', reasons: ['pollingLoop'] }] } });
  assert.deepEqual(stateOf(dir).stalls, ['a1:pollingLoop']);
  const again = await watch({ runDir: dir, gh, now: clock.now, sleep: clock.sleep, health, config, maxMinutes: 3 });
  assert.equal(again.code, EXIT_TIMEOUT, 'the same stall is reported once');
  assert.deepEqual(stateOf(dir).stalls, ['a1:pollingLoop'], 'PR polling keeps the stall keys');
  flagged = [{ agentId: 'a1', reasons: ['pollingLoop'] }, { agentId: 'a2', reasons: ['idle'] }];
  const second = await watch({ runDir: dir, gh, now: clock.now, sleep: clock.sleep, health, config, maxMinutes: 3 });
  assert.deepEqual(second.result.stalled.map((f) => f.agentId), ['a2'], 'only the new stall');
  const logs = [];
  assert.equal(checkStalls(() => { throw new Error('boom\nmore'); }, artifact(dir, 'pr-watch-state.json'), clock.now, (m) => logs.push(m)), null);
  assert.deepEqual(logs, ['agents-health failed, skipped: boom']);
  assert.equal(checkStalls(null, 'unused'), null);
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
