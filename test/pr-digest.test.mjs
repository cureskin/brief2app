import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX, ROOT } from './helpers.mjs';
import { PR_QUERY, QUERIES, normalizeSnapshot, snapshotHash, latestChecks, graphqlArgs, fetchSnapshot, MAX_PAGES } from '../lib/pr-query.mjs';
import {
  prWatchConfig, digestPr, buildDigest, digestLines, classifyFailure, isIgnored, attemptLookups, sonarSeen, sonarComment,
  summaryFindings, findingTitle, isAnswered, codeTokens, PR_WATCH_DEFAULTS, MAX_INFRA_ATTEMPT,
} from '../lib/pr-digest.mjs';
import { validate } from '../lib/validate.mjs';

const gql = (name) => JSON.parse(fs.readFileSync(path.join(FIX, 'graphql', name), 'utf8'));
const prNode = (name) => gql(name).data.repository.pullRequest;
const snap = (name, mutate) => {
  const node = structuredClone(prNode(name));
  if (mutate) mutate(node);
  return normalizeSnapshot(node);
};
const cfg = prWatchConfig({ selfLogin: 'run-agent', reviewBots: [{ login: 'review-bot[bot]', summaryMarker: '<b>Code Review</b>' }] });
const KEY = 'example-org/api#7';
const digest = (s, ctx = {}, c = cfg) => digestPr(KEY, s, c, { sonarExpected: true, ...ctx });
const contexts = (n) => n.commits.nodes[0].commit.statusCheckRollup.contexts.nodes;

test('the queries are read-only GraphQL queries: no mutation anywhere', () => {
  for (const q of QUERIES) {
    assert.match(q, /^query /);
    assert.doesNotMatch(q, /mutation/i);
  }
  const args = graphqlArgs(PR_QUERY, { repo: 'example-org/api', number: 7 }, 'CUR');
  assert.deepEqual(args.slice(0, 2), ['api', 'graphql']);
  assert.deepEqual(args.slice(4), ['-f', 'owner=example-org', '-f', 'name=api', '-F', 'number=7', '-f', 'after=CUR']);
});

test('no lib source calls SonarCloud or its Web API', () => {
  const dir = path.join(ROOT, 'lib');
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.mjs'))) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.doesNotMatch(text, /sonarcloud\.io/i, f);
    assert.doesNotMatch(text, /api\/issues/, f);
  }
});

test('normalizeSnapshot keeps the fields the digest needs, sorted and plain', () => {
  const s = snap('threads.json');
  assert.equal(s.state, 'OPEN');
  assert.equal(s.head, '1111111111111111111111111111111111111111');
  assert.deepEqual(s.reviews, [{ id: 801, author: 'human-reviewer', state: 'APPROVED', commit: s.head }]);
  assert.deepEqual(s.threads.map((t) => t.id), [301, 302, 303, 304, 305]);
  assert.deepEqual(s.threads[2].last, { id: 3031, author: 'run-agent', body: '"Rename this." Fixed in abc1234: renamed' });
  assert.deepEqual([s.threads[2].replies, s.threads[1].replies], [[{ id: 3031, author: 'run-agent', answer: true }], []]);
  assert.match(PR_QUERY, /last: comments\(last: 20\)/, 'a thread\'s last 20 comments: replies before a bot follow-up still count');
  assert.deepEqual(s.comments.map((c) => c.id), [701, 704, 705]);
  assert.deepEqual(s.checks.map((c) => c.name), ['SonarCloud Code Analysis', 'test']);
  const test = s.checks[1];
  assert.deepEqual([test.kind, test.workflow, test.id, test.runId, test.status, test.conclusion], ['run', 'ci', 5001, 9001, 'COMPLETED', 'SUCCESS']);
  const status = normalizeSnapshot({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [{ __typename: 'StatusContext', context: 'lint', state: 'PENDING' }, { __typename: 'StatusContext', context: 'cov', state: 'FAILURE' }] } } } }] } });
  assert.deepEqual(status.checks.map((c) => [c.kind, c.name, c.status, c.conclusion]), [['status', 'cov', 'COMPLETED', 'FAILURE'], ['status', 'lint', 'PENDING', 'PENDING']]);
  assert.deepEqual([status.state, status.labels, status.threads, status.comments], [null, [], [], []]);
  assert.throws(() => normalizeSnapshot(null), /not found/);
});

test('the state hash is stable and ignores the order of checks', () => {
  const a = snap('open-green.json');
  const b = snap('open-green.json', (n) => contexts(n).reverse());
  assert.equal(snapshotHash(a), snapshotHash(b));
  assert.match(snapshotHash(a), /^[0-9a-f]{64}$/);
  assert.notEqual(snapshotHash(a), snapshotHash(snap('open-green.json', (n) => { n.mergeable = 'CONFLICTING'; })));
});

test('latestChecks keeps only the newest run of a rerun job', () => {
  const c = (id, startedAt, conclusion) => ({ name: 'test', workflow: 'ci', id, startedAt, conclusion });
  assert.deepEqual(latestChecks([c(1, '2026-12-06T00:01:00Z', 'FAILURE'), c(2, '2026-12-06T00:09:00Z', 'SUCCESS')]).map((x) => x.id), [2]);
  assert.deepEqual(latestChecks([c(4, null, 'SUCCESS'), c(3, null, 'FAILURE')]).map((x) => x.id), [4], 'same start: the higher id');
});

test('a green, approved, mergeable PR with Sonar passed is MERGE with its evidence', () => {
  const e = digest(snap('open-green.json'));
  assert.equal(e.verdict, 'MERGE');
  assert.deepEqual(e.reasons, ['approved', 'checks: 2/2 green', 'sonar: quality gate passed, 0 new issues', 'deps merged: none']);
  assert.deepEqual([e.complete, e.waitingFor, e.items, e.head], [true, [], [], '1111111']);
});

test('MERGE gates: draft, mergeability, approval, approval on the head, dependencies and hold', () => {
  const v = (mutate, ctx) => { const e = digest(snap('open-green.json', mutate), ctx); return `${e.verdict} ${e.reasons.join('; ')}`; };
  assert.equal(v((n) => { n.isDraft = true; }), 'WAIT draft');
  assert.equal(v((n) => { n.mergeable = 'UNKNOWN'; }), 'WAIT mergeability unknown');
  assert.equal(v((n) => { n.mergeable = null; }), 'WAIT mergeability unknown');
  assert.equal(v((n) => { n.reviewDecision = 'REVIEW_REQUIRED'; }), 'WAIT no approval');
  assert.equal(v((n) => { n.reviewDecision = 'CHANGES_REQUESTED'; }), 'WAIT changes requested');
  const oldApproval = (n) => { n.latestReviews.nodes[0].commit.oid = '2222222222'; };
  assert.equal(v(oldApproval), 'MERGE approved; checks: 2/2 green; sonar: quality gate passed, 0 new issues; deps merged: none', 'an older approval counts by default');
  assert.equal(v(oldApproval, { requireApprovalOnHead: true }), 'WAIT approval is on 2222222, needs re-approval');
  assert.equal(v((n) => { n.latestReviews.nodes = []; }, { requireApprovalOnHead: true }), 'WAIT no approval');
  assert.match(v(undefined, { requireApprovalOnHead: true }), /^MERGE/);
  const order = { prs: { [KEY]: { dependsOn: ['example-org/api#5'], agent: 'api-developer' } } };
  assert.equal(v(undefined, { order, depsMerged: () => false }), 'WAIT deps open: example-org/api#5');
  assert.equal(v(undefined, { order, depsMerged: () => true }), 'MERGE approved; checks: 2/2 green; sonar: quality gate passed, 0 new issues; deps merged: example-org/api#5');
  assert.equal(v(undefined, { order: { prs: { [KEY]: { hold: 'deploy first' } } } }), 'WAIT hold: deploy first');
});

test('WAIT for an external fixer label, a running fix round, running checks or Sonar not reported on this head', () => {
  const label = digest(snap('open-green.json', (n) => { n.labels.nodes = [{ name: 'claude-pr-steward-watching' }]; }));
  assert.deepEqual([label.verdict, label.reasons], ['WAIT', ['external fixer: claude-pr-steward-watching']]);
  assert.deepEqual(digest(snap('test-failure.json'), { tracker: { fixing: { since: 'x' } } }).reasons, ['fix round running']);
  const running = digest(snap('open-green.json', (n) => { contexts(n)[0].status = 'IN_PROGRESS'; contexts(n)[0].conclusion = null; }));
  assert.deepEqual([running.verdict, running.reasons, running.complete, running.waitingFor], ['WAIT', ['checks running'], false, ['checks']]);
  const sonar = digest(snap('sonar-pending.json'));
  assert.deepEqual([sonar.verdict, sonar.reasons, sonar.waitingFor], ['WAIT', ['sonar not reported on this head'], ['sonar']]);
  const noSonarYet = digest(snap('open-green.json', (n) => { n.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [contexts(n)[0]]; }));
  assert.deepEqual([noSonarYet.verdict, noSonarYet.reasons], ['WAIT', ['sonar not reported on this head']], 'Sonar seen on this repo before: expected');
  const noSonarRepo = digestPr(KEY, snap('open-green.json', (n) => { n.comments.nodes = []; n.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = [contexts(n)[0]]; }), cfg, {});
  assert.deepEqual([noSonarRepo.verdict, noSonarRepo.reasons[2]], ['MERGE', 'sonar: not used']);
  const incomplete = digest(normalizeSnapshot(prNode('open-green.json'), { complete: false }));
  assert.deepEqual(incomplete.reasons, ['snapshot incomplete']);
});

test('ignored checks never block a merge, but a fix round waits for them', () => {
  const claude = { __typename: 'CheckRun', name: 'claude-review', status: 'IN_PROGRESS', conclusion: null, databaseId: 5003, checkSuite: { workflowRun: { databaseId: 9003, workflow: { name: 'claude-review' } } }, steps: { nodes: [] }, annotations: { nodes: [] } };
  const merge = digest(snap('open-green.json', (n) => contexts(n).push(claude)));
  assert.deepEqual([merge.verdict, merge.complete, merge.waitingFor], ['MERGE', false, ['ignored checks']]);
  const failedClaude = digest(snap('open-green.json', (n) => contexts(n).push({ ...claude, status: 'COMPLETED', conclusion: 'FAILURE' })));
  assert.equal(failedClaude.verdict, 'MERGE', 'its failure is ignored too');
  const routeWaits = digest(snap('threads.json', (n) => contexts(n).push(claude)));
  assert.deepEqual([routeWaits.verdict, routeWaits.reasons], ['WAIT', ['findings so far: 5', 'waiting for ignored checks']]);
  assert.equal(isIgnored({ name: 'review', workflow: 'Claude Review' }, ['claude*']), true);
  assert.equal(isIgnored({ name: 'review', workflow: 'Claude Review' }, ['claude review / review']), true);
  assert.equal(isIgnored({ name: 'test', workflow: null }, ['claude-review']), false);
  assert.deepEqual(PR_WATCH_DEFAULTS.ignoredChecks, ['claude-review']);
});

test('a Sonar annotation is a ROUTE item with rule, file:line and the title verbatim', () => {
  const e = digest(snap('sonar-annotation.json'));
  assert.equal(e.verdict, 'ROUTE');
  assert.deepEqual(e.reasons, ['sonar: 1 new issues']);
  assert.deepEqual(e.items, [{ kind: 'sonar', id: 5002, path: 'src/retry.ts', line: 42, title: "Remove this unused import of 'delay'.", rule: 'typescript:S1128' }]);
  const answered = digest(snap('sonar-annotation.json', (n) => n.comments.nodes.push({ databaseId: 790, author: { login: 'run-agent' }, body: '"Remove this unused import of delay." Not changed: kept for the next task' })));
  assert.equal(answered.verdict, 'MERGE', 'a Not changed answer with the title closes it');
  const fixedClaim = digest(snap('sonar-annotation.json', (n) => n.comments.nodes.push({ databaseId: 791, author: { login: 'run-agent' }, body: '"Remove this unused import of delay." Fixed in abc1234' })));
  assert.equal(fixedClaim.verdict, 'ROUTE', 'a Fixed in claim does not hide an annotation still reported on this head');
});

test('a failed quality gate without annotations routes with the bot comment counts', () => {
  const e = digest(snap('sonar-gate-failed.json'));
  assert.equal(e.verdict, 'ROUTE');
  assert.deepEqual(e.reasons, ['sonar quality gate failed (3 new issues, 1 security hotspots, 41.5% coverage on new code, 0% duplication on new code)']);
  assert.deepEqual(e.items, [{ kind: 'sonar', id: 5002, path: null, line: null, title: 'sonar quality gate failed', rule: 'quality-gate' }]);
  assert.deepEqual(sonarComment('nothing'), { gate: null, newIssues: null, hotspots: null, coverage: null, duplication: null });
  assert.equal(digest(snap('sonar-gate-failed.json', (n) => { n.comments.nodes = []; })).reasons[0], 'sonar quality gate failed');
});

test('an infra flake is RERUN with an infra root-cause fix item, at most twice per head', () => {
  const s = snap('infra-flake.json');
  assert.deepEqual(attemptLookups(s, cfg, {}), [{ checkRunId: 5001, runId: 9001 }]);
  assert.deepEqual(attemptLookups(s, cfg, { 5001: 1 }), [], 'cached');
  const first = digest(s, { attempts: { 5001: 1 } });
  assert.equal(first.verdict, 'RERUN');
  assert.deepEqual(first.reasons, ['infra flake: ci / test failed in Setup Node, attempt 1']);
  assert.deepEqual(first.items, [
    { kind: 'check', id: 5001, path: null, line: null, title: 'infra flake: ci / test failed in Setup Node', rule: 'rerun', runId: 9001, step: 'Setup Node', attempt: 1 },
    { kind: 'check', id: 5001, path: null, line: null, title: 'root-cause fix: ci / test failed in setup step Setup Node', rule: 'infra-fix', runId: 9001, step: 'Setup Node' },
  ]);
  assert.equal(digest(s, { attempts: { 5001: 2 } }).verdict, 'RERUN');
  const third = digest(s, { attempts: { 5001: MAX_INFRA_ATTEMPT } });
  assert.deepEqual([third.verdict, third.reasons], ['WAIT', ['infra flake, rerun twice: for the human (ci / test failed in Setup Node)']]);
  assert.deepEqual(third.items.map((i) => i.rule), ['infra-fix']);
  const withFinding = digest(snap('infra-flake.json', (n) => { contexts(n)[1] = structuredClone(prNode('sonar-annotation.json').commits.nodes[0].commit.statusCheckRollup.contexts.nodes[1]); }), { attempts: { 5001: 1 } });
  assert.equal(withFinding.verdict, 'ROUTE', 'a push is coming anyway: no rerun');
  assert.deepEqual(withFinding.items.map((i) => i.rule), ['typescript:S1128', 'rerun', 'infra-fix']);
});

test('a failure in the check step is ROUTE with a root-cause fix item, never RERUN, even after "passes locally"', () => {
  const e = digest(snap('test-failure.json'));
  assert.equal(e.verdict, 'ROUTE');
  assert.deepEqual(e.reasons, ['failed: ci / test (root-cause fix)']);
  assert.deepEqual(e.items, [
    { kind: 'check', id: 5001, path: null, line: null, title: 'ci / test failed in Run tests', rule: 'root-cause-fix', runId: 9001, step: 'Run tests' },
    { kind: 'annotation', id: 5001, path: 'test/retry.test.ts', line: 17, title: 'expected 0, received 3', rule: 'retry resets the counter' },
  ]);
  assert.deepEqual(attemptLookups(snap('test-failure.json'), cfg), [], 'no run lookup for a test failure');
  const status = digest(snap('open-green.json', (n) => contexts(n).push({ __typename: 'StatusContext', context: 'coverage', state: 'FAILURE' })));
  assert.deepEqual([status.verdict, status.items[0].title], ['ROUTE', 'coverage failure']);
});

test('classifyFailure reads the failing step', () => {
  const s = (name, conclusion) => ({ name, conclusion });
  assert.deepEqual(classifyFailure({ steps: [s('Set up job', 'SUCCESS'), s('npm ci', 'FAILURE'), s('Run tests', 'SKIPPED'), s('Post Run actions/checkout@v4', 'SUCCESS')] }), { type: 'infra', step: 'npm ci' });
  assert.deepEqual(classifyFailure({ steps: [s('Checkout', 'SUCCESS'), s('Run tests', 'FAILURE')] }), { type: 'test', step: 'Run tests' });
  assert.deepEqual(classifyFailure({ steps: [s('Setup Node', 'FAILURE'), s('Lint', 'SUCCESS')] }), { type: 'test', step: 'Setup Node' }, 'a real step ran');
  assert.deepEqual(classifyFailure({ steps: [], conclusion: 'STARTUP_FAILURE' }), { type: 'infra', step: null });
  assert.deepEqual(classifyFailure({ steps: [], conclusion: 'FAILURE' }), { type: 'test', step: null });
  assert.deepEqual(classifyFailure({ steps: [s('Run tests', 'SUCCESS')], conclusion: 'FAILURE' }), { type: 'test', step: null });
});

test('threads: a review thread counts as answered only by a reply in its own thread; guide findings without a thread keep the PR-level rule', () => {
  const e = digest(snap('threads.json'));
  assert.equal(e.verdict, 'ROUTE');
  assert.deepEqual(e.reasons, ['threads: 4 unanswered', 'bot findings: 1 open']);
  assert.deepEqual(e.items, [
    { kind: 'thread', id: 301, path: 'src/retry.ts', line: 11, title: '`retryCount` is never reset after a successful call', rule: null, replyTo: 'thread 301' },
    { kind: 'thread', id: 302, path: 'src/retry.ts', line: 12, title: 'Please add a timeout here.', rule: null, replyTo: 'thread 302' },
    { kind: 'thread', id: 304, path: 'src/retry.ts', line: 14, title: 'Resolved nit', rule: null, replyTo: 'thread 304' },
    { kind: 'thread', id: 305, path: 'src/retry.ts', line: 15, title: 'Missing timeout on fetch', rule: null, replyTo: 'thread 305' },
    { kind: 'thread', id: null, path: null, line: null, title: 'Prefer const for limit', rule: 'Nit', replyTo: 'no thread, PR-level comment 705' },
  ]);
  // 301: the run comment 704 quotes its title, but a PR-level comment no longer answers a thread; 303: answered in its
  // thread; 304: resolved without a reply is still unanswered; "Prefer const for limit" has no inline thread, so the
  // PR-level answer rule still applies to it.
  const guideAnswered = digest(snap('threads.json', (n) => n.comments.nodes.push({ databaseId: 706, author: { login: 'run-agent' }, body: '"Prefer const for limit" Not changed: the value is reassigned' })));
  assert.deepEqual(guideAnswered.reasons, ['threads: 4 unanswered'], 'a guide finding without a thread is answered by a PR comment');
  const noSelf = digestPr(KEY, snap('threads.json'), prWatchConfig({ reviewBots: [{ login: 'review-bot[bot]' }] }), { sonarExpected: true });
  assert.deepEqual(noSelf.items.map((i) => i.id), [301, 302, 304, 305, null], 'without selfLogin, a reply by someone else than the root author counts');
  // the run's reply stays an answer when the bot replies after it (the thread's last 20 comments are read)
  const followUp = snap('threads.json', (n) => {
    const t = n.reviewThreads.nodes[0];
    t.root.totalCount = 3;
    t.last.nodes = [t.root.nodes[0], { databaseId: 3011, author: { login: 'run-agent' }, body: 'Fixed in abc1234: reset on success' }, { databaseId: 3012, author: { login: 'review-bot[bot]' }, body: 'Thanks' }];
  });
  assert.deepEqual(followUp.threads[0].replies, [{ id: 3011, author: 'run-agent', answer: true }, { id: 3012, author: 'review-bot[bot]', answer: false }]);
  assert.deepEqual(digest(followUp).items.map((i) => i.id), [302, 304, 305, null]);
  // with selfLogin, the run's own reply counts without an answer word; another account's plain reply does not
  const plain = (login) => snap('threads.json', (n) => {
    const t = n.reviewThreads.nodes[1];
    t.root.totalCount = 2;
    t.last.nodes = [{ databaseId: 3021, author: { login }, body: 'flake: ci / test failed in Setup Node' }];
  });
  assert.equal(digest(plain('run-agent')).items.some((i) => i.id === 302), false);
  assert.equal(digest(plain('someone-else')).items.some((i) => i.id === 302), true);
  // an older snapshot without replies falls back to the thread's last comment
  const old = snap('threads.json');
  for (const t of old.threads) delete t.replies;
  assert.deepEqual(digest(old).items.map((i) => i.id), [301, 302, 304, 305, null]);
  assert.deepEqual(digest(snap('threads.json', (n) => { for (const t of n.reviewThreads.nodes) { t.root.totalCount = 1; t.last.nodes = t.root.nodes; } })).items.filter((i) => i.id).length, 5);
});

test('changes requested on this head is a ROUTE item; on an older head it waits for re-review', () => {
  const req = (oid) => (n) => { n.reviewDecision = 'CHANGES_REQUESTED'; n.latestReviews.nodes = [{ databaseId: 802, state: 'CHANGES_REQUESTED', author: { login: 'human-reviewer' }, commit: { oid } }]; };
  const onHead = digest(snap('open-green.json', req('1111111111111111111111111111111111111111')));
  assert.deepEqual([onHead.verdict, onHead.reasons, onHead.items[0].replyTo], ['ROUTE', ['changes requested on this head'], 'review 802: answer with a PR comment']);
  assert.deepEqual(digest(snap('open-green.json', req('2222222'))).reasons, ['changes requested']);
});

test('a conflict or CI that did not start routes at once, even while other reporters are pending', () => {
  const conflict = digest(snap('sonar-pending.json', (n) => { n.mergeable = 'CONFLICTING'; }));
  assert.deepEqual([conflict.verdict, conflict.reasons, conflict.complete], ['ROUTE', ['conflict'], false]);
  const order = { prs: { [KEY]: { dependsOn: ['example-org/api#5'] } } };
  const depsOpen = digest(snap('open-green.json', (n) => { n.mergeStateStatus = 'DIRTY'; }), { order });
  assert.deepEqual([depsOpen.reasons, depsOpen.items[0].title], [['conflict (deps open: conflicts only)'], 'conflicts with the default branch (deps open: conflicts only)']);
  const none = (n) => { n.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = []; };
  assert.deepEqual(digest(snap('open-green.json', none)).reasons, ['CI not started yet']);
  const due = digest(snap('open-green.json', none), { noChecksDue: true });
  assert.deepEqual([due.verdict, due.reasons, due.items[0].kind], ['ROUTE', ['CI did not start'], 'noChecks']);
});

test('merged and closed PRs get their own verdicts', () => {
  assert.deepEqual(digest(snap('merged.json')).verdict, 'MERGED');
  assert.deepEqual(digest(snap('merged.json', (n) => { n.state = 'CLOSED'; n.mergedAt = null; })).reasons, ['closed without merge']);
});

test('answer matching: verbatim title or every code token, with an answer word', () => {
  assert.equal(isAnswered('`retryCount` is never reset', ['Fixed in abc1234: retryCount is never reset']), true);
  assert.equal(isAnswered('`retryCount` is never reset', ['Fixed in abc1234: reset retryCount on success']), true, 'code tokens');
  assert.equal(isAnswered('`retryCount` is never reset', ['retryCount is never reset']), false, 'no answer word');
  assert.equal(isAnswered('Add a timeout', ['Fixed in abc: something else']), false);
  assert.equal(isAnswered('', ['Fixed in abc']), false);
  assert.deepEqual(codeTokens('Use api.client and max_retries in PR 1234 with HTTP and an API'), ['api.client', 'max_retries', '1234', 'HTTP']);
  assert.equal(findingTitle('💡 **Bug:** `x` is wrong\nmore'), '`x` is wrong');
  assert.equal(findingTitle('<b>Nit:</b> rename'), 'rename');
  assert.equal(findingTitle('retryCount: never reset'), 'retryCount: never reset', 'no bold label: kept');
  assert.equal(findingTitle(undefined), '');
  assert.deepEqual(summaryFindings('<summary>✅ <b>Bug:</b> done</summary><summary>⚠️ <b>Bug:</b> open one · <a>#1</a></summary>'), [{ kind: 'Bug', title: 'open one' }]);
});

test('sonarSeen: the Sonar check or its bot comment on the PR; an empty check name turns Sonar off', () => {
  assert.equal(sonarSeen(snap('open-green.json'), cfg), true);
  assert.equal(sonarSeen(snap('open-green.json', (n) => { n.comments.nodes = []; n.commits.nodes[0].commit.statusCheckRollup.contexts.nodes = []; }), cfg), false);
  const off = prWatchConfig({ sonar: { checkName: '' } });
  assert.equal(sonarSeen(snap('open-green.json'), off), false);
  assert.deepEqual(off.sonar.botLogins, PR_WATCH_DEFAULTS.sonar.botLogins);
  assert.deepEqual(prWatchConfig(null).skipLabels, ['claude-pr-steward-watching']);
});

test('buildDigest sorts by verdict and pick order and lists at most one MERGE per repo in merge order', () => {
  const e = (key, verdict, extra = {}) => ({ key, head: 'abc1234', verdict, reasons: [verdict.toLowerCase()], complete: true, waitingFor: [], items: [], ...extra });
  const order = { order: ['example-org/api#3', 'example-org/api#1', 'example-org/ui#2', 'example-org/ui#4'], prs: { 'example-org/ui#9': { dependsOn: ['example-org/api#8'] } } };
  const entries = [
    e('example-org/api#1', 'MERGE'), e('example-org/ui#4', 'MERGE'), e('example-org/api#3', 'MERGE'), e('example-org/ui#2', 'WAIT'),
    e('example-org/ui#5', 'ROUTE'), e('example-org/ui#6', 'ROUTE'), e('example-org/ui#9', 'ROUTE'), e('example-org/api#8', 'MERGED'),
  ];
  const snapshots = { 'example-org/ui#6': { reviewDecision: 'APPROVED' } };
  const d = buildDigest(entries, { order, snapshots, depsMerged: (k) => k === 'example-org/api#8', generatedAt: '2026-12-06T00:00:00.000Z' });
  assert.deepEqual(d.prs.map((p) => p.key), ['example-org/api#3', 'example-org/api#1', 'example-org/ui#4', 'example-org/ui#9', 'example-org/ui#6', 'example-org/ui#5', 'example-org/ui#2', 'example-org/api#8']);
  assert.deepEqual(d.nextMerge, ['example-org/api#3', 'example-org/ui#4']);
  assert.deepEqual(buildDigest([]).nextMerge, []);
});

test('digestLines prints one line per PR and per item, then NEXT_MERGE; the digest matches its schema', () => {
  const entries = [digest(snap('threads.json'), { order: { prs: { [KEY]: { agent: 'api-developer' } } } }), digestPr('example-org/api#8', snap('infra-flake.json'), cfg, { attempts: { 5001: 1 } })];
  const d = buildDigest(entries, { generatedAt: '2026-12-06T00:00:00.000Z' });
  const lines = digestLines(d);
  assert.deepEqual(lines, [
    'ROUTE example-org/api#7 1111111 threads: 4 unanswered; bot findings: 1 open -> api-developer',
    'thread example-org/api#7 301 src/retry.ts:11 "`retryCount` is never reset after a successful call" reply=thread 301',
    'thread example-org/api#7 302 src/retry.ts:12 "Please add a timeout here." reply=thread 302',
    'thread example-org/api#7 304 src/retry.ts:14 "Resolved nit" reply=thread 304',
    'thread example-org/api#7 305 src/retry.ts:15 "Missing timeout on fetch" reply=thread 305',
    'thread example-org/api#7 - - "Prefer const for limit" rule=Nit reply=no thread, PR-level comment 705',
    'RERUN example-org/api#8 1111111 infra flake: ci / test failed in Setup Node, attempt 1',
    'check example-org/api#8 5001 - "infra flake: ci / test failed in Setup Node" rule=rerun run=9001 attempt=1',
    'check example-org/api#8 5001 - "root-cause fix: ci / test failed in setup step Setup Node" rule=infra-fix run=9001',
    'NEXT_MERGE -',
  ]);
  assert.deepEqual(validate('pr-digest.schema.json', d), { valid: true, errors: [] });
  const merge = buildDigest([digest(snap('open-green.json'))], { generatedAt: '2026-12-06T00:00:00.000Z' });
  assert.deepEqual(digestLines(merge), ['MERGE example-org/api#7 1111111 approved; checks: 2/2 green; sonar: quality gate passed, 0 new issues; deps merged: none', 'NEXT_MERGE example-org/api#7']);
  assert.deepEqual(validate('pr-digest.schema.json', merge).valid, true);
});

test('fetchSnapshot makes one call for a normal PR and follows pages past 100 threads', async () => {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    const after = args.find((a) => a.startsWith('after='));
    return JSON.stringify(gql(after ? 'threads-page2.json' : 'threads-page1.json'));
  };
  const r = await fetchSnapshot({ repo: 'example-org/api', number: 7 }, gh);
  assert.equal(r.calls, 2);
  assert.equal(calls[1].at(-1), 'after=Y3Vyc29yOjEwMA==');
  assert.equal(r.snapshot.threads.length, 101);
  assert.deepEqual(r.rate, { cost: 4, remaining: 4980, resetAt: '2026-12-06T01:00:00Z' });
  assert.equal(r.snapshot.complete, true);
  const one = await fetchSnapshot({ repo: 'example-org/api', number: 7 }, () => JSON.stringify(gql('open-green.json')));
  assert.deepEqual([one.calls, one.hash], [1, snapshotHash(one.snapshot)]);
});

test('fetchSnapshot stops after MAX_PAGES, marks the snapshot incomplete, and reports missing PRs and errors', async () => {
  const endless = (args) => {
    const page = args.find((a) => a.startsWith('after='));
    if (!page) return JSON.stringify(gql('threads-page1.json'));
    return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: 'more' }, nodes: [] } } } } });
  };
  const r = await fetchSnapshot({ repo: 'example-org/api', number: 7 }, endless);
  assert.deepEqual([r.calls, r.snapshot.complete], [1 + MAX_PAGES, false]);
  await assert.rejects(fetchSnapshot({ repo: 'example-org/api', number: 7 }, () => JSON.stringify({ data: { repository: { pullRequest: null } } })), /example-org\/api#7: pull request not found/);
  await assert.rejects(fetchSnapshot({ repo: 'example-org/api', number: 7 }, () => JSON.stringify({ errors: [{ message: 'Bad credentials' }] })), /graphql: Bad credentials/);
  const checksPage = (args) => {
    const page = args.find((a) => a.startsWith('after='));
    if (!page) {
      const first = gql('open-green.json');
      first.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.pageInfo = { hasNextPage: true, endCursor: 'c1' };
      return JSON.stringify(first);
    }
    return JSON.stringify({ data: { rateLimit: null, repository: { pullRequest: { commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [{ __typename: 'StatusContext', context: 'extra', state: 'SUCCESS' }] } } } }] } } } } });
  };
  const more = await fetchSnapshot({ repo: 'example-org/api', number: 7 }, checksPage);
  assert.deepEqual(more.snapshot.checks.map((c) => c.name), ['extra', 'SonarCloud Code Analysis', 'test']);
  assert.equal(more.rate.remaining, 4990, 'a page without rateLimit keeps the last one');
});
