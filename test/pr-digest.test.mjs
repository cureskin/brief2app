import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  checksOf, codeTokens, findingsOf, isAnswered, sonarOf, threadsOf, approvedOnHead, verdictOf, nextMerges, digest, formatDigest,
} from '../lib/pr-digest.mjs';
import { tmpProject, cli, FIX } from './helpers.mjs';

const SONAR = (findings) => ({
  author: { login: 'sonarqubecloud' }, url: 'https://github.com/o/api/pull/1#issuecomment-555',
  body: `<b>Code Review</b> Compared \`abc1234\`\n${findings.map(([mark, kind, title]) => `<details><summary>${mark} <b>${kind}:</b> ${title}</summary>body</details>`).join('\n')}`,
});

test('checksOf: pending, failed and green checks; ignored names skipped', () => {
  const r = checksOf([
    { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', name: 'e2e', status: 'IN_PROGRESS', conclusion: '' },
    { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' },
    { __typename: 'StatusContext', context: 'sonar', state: 'PENDING' },
    { __typename: 'StatusContext', context: 'deploy', state: 'SUCCESS' },
    { __typename: 'CheckRun', name: 'claude-review', status: 'COMPLETED', conclusion: 'FAILURE' },
    { name: 'skipped', status: 'COMPLETED', conclusion: 'SKIPPED' },
    {},
  ], new Set(['claude-review']));
  assert.deepEqual(r, { failed: ['lint=failure'], pending: ['e2e', 'sonar', ''], total: 7 });
});

test('findings, code tokens and answers follow the verbatim-title rule', () => {
  const body = SONAR([['💡', 'Bug', 'Null check missing in getUserById'], ['✅', 'Smell', 'Done already'], ['ℹ️', 'Cross-PR', 'Port 4300 hard-coded · <a>#155</a>']]).body;
  assert.deepEqual(findingsOf(body), [{ kind: 'Bug', title: 'Null check missing in getUserById' }, { kind: 'Cross-PR', title: 'Port 4300 hard-coded' }]);
  assert.deepEqual(codeTokens('Rename user_id in config.port, see getUserById and HTTP 4300'), ['user_id', 'config.port', 'getUserById', 'HTTP', '4300']);
  const f = { title: 'Null check missing in getUserById' };
  assert.equal(isAnswered(f, ['"Null check missing in getUserById" Fixed in abc1234: guard added']), true, 'title verbatim');
  assert.equal(isAnswered(f, ['Fixed in abc1234: getUserById now guards null']), true, 'every code token');
  assert.equal(isAnswered(f, ['Null check missing in getUserById']), false, 'no answer word');
  assert.equal(isAnswered({ title: 'Too complex' }, ['Not changed: too complex is fine']), true);
  assert.equal(isAnswered({ title: 'Too complex' }, ['Not changed: fine']), false, 'no tokens and no verbatim title');
});

test('sonarOf reads the latest Code Review comment; threadsOf needs an answer by self', () => {
  const old = SONAR([['💡', 'Bug', 'oldThing broken']]);
  const latest = SONAR([['💡', 'Bug', 'Null check missing in getUserById'], ['💡', 'Smell', 'Unused import fooBar']]);
  const s = sonarOf([old, { author: { login: 'me' }, body: 'hi' }, latest], ['Fixed in abc: fooBar import removed']);
  assert.deepEqual([s.id, s.open.map((f) => f.title)], ['555', ['Null check missing in getUserById']]);
  assert.deepEqual(sonarOf([], []), { open: [], id: null });
  const rc = [
    { id: 1, user: { login: 'reviewer' }, body: 'rename this', created_at: '2026-12-08T01:00:00Z' },
    { id: 2, in_reply_to_id: 1, user: { login: 'me' }, body: '"rename this" Fixed in abc1234: renamed', created_at: '2026-12-08T02:00:00Z' },
    { id: 3, user: { login: 'claude[bot]' }, body: 'nit', created_at: '2026-12-08T01:00:00Z' },
    { id: 4, in_reply_to_id: 3, user: { login: 'me' }, body: 'looking', created_at: '2026-12-08T02:00:00Z' },
    { id: 5, user: { login: 'claude[bot]' }, body: '<summary>💡 <b>Bug:</b> Leak in poolSize</summary>', created_at: '2026-12-08T01:00:00Z' },
    { id: 6, user: { login: 'me' }, body: 'note to self', created_at: '2026-12-08T01:00:00Z' },
  ];
  assert.deepEqual(threadsOf(rc, 'me', ['Fixed in def: poolSize capped']), [3]);
  assert.deepEqual(threadsOf(rc, 'me', []), [3, 5]);
});

test('approvedOnHead needs the approval on the head commit when reviews name commits', () => {
  assert.equal(approvedOnHead({ headRefOid: 'h2', latestReviews: [{ state: 'APPROVED', commit: { oid: 'h2' } }] }), true);
  assert.equal(approvedOnHead({ headRefOid: 'h2', reviewDecision: 'APPROVED', latestReviews: [{ state: 'APPROVED', commit: { oid: 'h1' } }] }), false);
  assert.equal(approvedOnHead({ headRefOid: 'h2', reviewDecision: 'APPROVED', latestReviews: [] }), true);
  assert.equal(approvedOnHead({ headRefOid: 'h2', reviewDecision: 'REVIEW_REQUIRED' }), false);
});

test('verdictOf orders the reasons: fixing, conflict, failed, sonar, threads, pending, mergeable, approval, deps, draft', () => {
  const pr = { mergeable: 'MERGEABLE', headRefOid: 'h', reviewDecision: 'APPROVED', latestReviews: [{ state: 'APPROVED', commit: { oid: 'h' } }], isDraft: false };
  const green = { failed: [], pending: [], total: 3 };
  const base = { pr, fixing: false, checks: green, sonar: { open: [], id: null }, threads: [], depsOpen: [] };
  const v = (over) => verdictOf({ ...base, ...over });
  assert.deepEqual(v({}), { verdict: 'MERGE', why: '' });
  assert.deepEqual(v({ fixing: true, checks: { failed: ['x'], pending: [], total: 1 } }), { verdict: 'WAIT', why: 'fix round running' });
  assert.deepEqual(v({ pr: { ...pr, mergeable: 'CONFLICTING' } }), { verdict: 'ROUTE', why: 'conflict' });
  assert.equal(v({ pr: { ...pr, mergeable: 'CONFLICTING' }, depsOpen: ['o/api#1'] }).verdict, 'WAIT');
  assert.deepEqual(v({ checks: { failed: ['lint=failure'], pending: [], total: 2 } }), { verdict: 'ROUTE', why: 'failed: lint=failure' });
  assert.match(v({ sonar: { open: [{ kind: 'Bug', title: 'Null check' }], id: '555' } }).why, /^sonar open 1 \(comment 555\): Bug: Null check$/);
  assert.deepEqual(v({ threads: [3, 5] }), { verdict: 'ROUTE', why: 'unanswered threads 3,5' });
  assert.deepEqual(v({ checks: { failed: [], pending: ['e2e'], total: 3 } }), { verdict: 'WAIT', why: 'checks running 1/3' });
  assert.deepEqual(v({ checks: { failed: [], pending: [], total: 0 } }), { verdict: 'WAIT', why: 'no checks on head' });
  assert.deepEqual(v({ pr: { ...pr, mergeable: 'UNKNOWN' } }), { verdict: 'WAIT', why: 'mergeable UNKNOWN' });
  assert.deepEqual(v({ pr: { ...pr, reviewDecision: 'REVIEW_REQUIRED', latestReviews: [] } }), { verdict: 'WAIT', why: 'needs human approval' });
  assert.match(v({ pr: { ...pr, latestReviews: [{ state: 'APPROVED', commit: { oid: 'old' } }] } }).why, /re-approval/);
  assert.deepEqual(v({ depsOpen: ['o/api#1'] }), { verdict: 'WAIT', why: 'deps o/api#1' });
  assert.deepEqual(v({ pr: { ...pr, isDraft: true } }), { verdict: 'WAIT', why: 'draft' });
});

test('nextMerges picks at most one PR per repo, in merge order', () => {
  const rows = [{ key: 'o/api#3', verdict: 'MERGE' }, { key: 'o/api#2', verdict: 'MERGE' }, { key: 'o/ui#9', verdict: 'MERGE' }, { key: 'o/ui#8', verdict: 'WAIT' }];
  assert.deepEqual(nextMerges(rows, ['o/api#2', 'o/ui#9']), ['o/api#2', 'o/ui#9']);
  assert.deepEqual(nextMerges(rows, []), ['o/api#2', 'o/ui#9']);
});

/** Fake gh answering the digest's GET calls. */
function fakeGh(world) {
  const calls = [];
  const fn = (args) => {
    calls.push(args);
    if (args[0] === 'api' && args[1] === 'user') return { login: 'me' };
    if (args[0] === 'pr' && args[1] === 'view') {
      const v = world.views[`${args[4]}#${args[2]}`];
      return args[6] === 'state' ? { state: v?.state ?? 'OPEN' } : v;
    }
    if (args[0] === 'api') {
      assert.deepEqual(args.slice(1, 5), ['--method', 'GET', '--paginate', '--slurp']);
      return [world.reviewComments[args[5]] || []];
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  fn.calls = calls;
  return fn;
}

test('digest gives one verdict per open tracked PR and a NEXT_MERGE line', () => {
  const ok = (head, over = {}) => ({
    state: 'OPEN', headRefOid: head, mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', isDraft: false,
    latestReviews: [{ state: 'APPROVED', commit: { oid: head } }],
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'CheckRun', name: 'claude', status: 'COMPLETED', conclusion: 'FAILURE' }],
    comments: [], ...over,
  });
  const world = {
    views: {
      'o/api#1': ok('1111111aaa'),
      'o/api#2': ok('2222222bbb'),
      'o/api#3': ok('3333333ccc', { comments: [SONAR([['💡', 'Bug', 'Null check missing in getUserById']])] }),
      'o/ui#4': ok('4444444ddd'),
      'o/ui#5': ok('5555555eee', { state: 'MERGED' }),
      'o/ui#6': ok('6666666fff'),
      'o/api#9': { state: 'MERGED' },
    },
    reviewComments: { 'repos/o/ui/pulls/6/comments?per_page=100': [{ id: 70, user: { login: 'claude[bot]' }, body: 'nit', created_at: 'x' }] },
  };
  const tracker = { prs: {
    'o/api#1': { state: 'open' }, 'o/api#2': { state: 'open' }, 'o/api#3': { state: 'open', developer: 'api-developer' },
    'o/ui#4': { state: 'open', fixing: { since: 'x', items: [] } }, 'o/ui#5': { state: 'open' }, 'o/ui#6': { state: 'open', agentId: 'aui6' },
    'o/ui#7': { state: 'merged' }, 'bad-key': { state: 'open' },
  } };
  const mergeOrder = { selfLogin: 'me', order: ['o/api#2', 'o/api#1'], prs: { 'o/api#1': { dependsOn: ['o/api#9', 'o/ui#7'] }, 'o/ui#6': { hold: 'release first' } } };
  const gh = fakeGh(world);
  const d = digest({ tracker, mergeOrder, gh, ignoredChecks: ['claude'] });
  const byKey = Object.fromEntries(d.rows.map((r) => [r.key, r]));
  assert.deepEqual(d.rows.map((r) => [r.key, r.verdict]), [
    ['o/ui#5', 'CLOSED'], ['o/api#2', 'MERGE'], ['o/api#1', 'MERGE'], ['o/api#3', 'ROUTE'], ['o/ui#6', 'ROUTE'], ['o/ui#4', 'WAIT'],
  ]);
  assert.equal(byKey['o/api#3'].agent, 'api-developer');
  assert.equal(byKey['o/ui#6'].why, 'unanswered threads 70; hold: release first');
  assert.deepEqual(d.nextMerge, ['o/api#2']);
  assert.ok(gh.calls.every((a) => (a[0] === 'pr' ? a[1] === 'view' : a[2] === 'GET' || a[1] === 'user')), 'GET only');
  assert.equal(gh.calls.filter((a) => a[1] === 'user').length, 0, 'selfLogin from merge-order.json');
  const text = formatDigest(d);
  assert.match(text, /^ROUTE {2}o\/api#3 3333333 sonar open 1 \(comment 555\): Bug: Null check missing in getUserById -> api-developer$/m);
  assert.match(text, /\nNEXT_MERGE o\/api#2\n$/);
  assert.equal(formatDigest({ rows: [], nextMerge: [] }), 'NEXT_MERGE -\n');
  const noOrder = digest({ tracker: { prs: { 'o/api#2': { state: 'open' } } }, gh: fakeGh(world) });
  assert.deepEqual(noOrder.nextMerge, [], 'the failing claude check counts when not ignored');
});

test('pr-digest CLI: empty tracker prints NEXT_MERGE -', (t) => {
  const dir = tmpProject(t);
  const run = cli(dir, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(run.code, 0, run.stderr);
  const { runId, runDir } = run.json;
  fs.writeFileSync(path.join(runDir, 'artifacts', 'pr-tracker.json'), JSON.stringify({ checkedAt: null, prs: {} }));
  fs.writeFileSync(path.join(runDir, 'artifacts', 'merge-order.json'), JSON.stringify({ selfLogin: 'me' }));
  const r = cli(dir, ['pr-digest', runId]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, 'NEXT_MERGE -\n');
  assert.deepEqual(cli(dir, ['pr-digest', runId, '--json']).json, { rows: [], nextMerge: [] });
});
