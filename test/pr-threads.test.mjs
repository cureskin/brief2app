import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, cli, write, FIX } from './helpers.mjs';
import * as st from '../lib/state.mjs';
import { writeJson } from '../lib/fsutil.mjs';
import {
  parsePrKey, threadStatus, checkThreads, threadsFile, fixRoundThreadErrors, EXIT_UNANSWERED,
} from '../lib/pr-threads.mjs';
import { isOurs } from '../lib/pr-digest.mjs';
import { THREADS_QUERY, THREADS_PAGE_QUERY, MAX_PAGES } from '../lib/pr-query.mjs';
import { decide as artifactDecide } from '../hooks/scripts/artifact-check.mjs';

const KEY = 'example-org/api#7';
const BOT = 'pr-agent-csk[bot]';
const c = (id, login, body) => ({ databaseId: id, author: login ? { login } : null, body });
/** One reviewThreads node as the GraphQL query returns it: its root and its last comment. */
const th = (root, last = root, o = {}) => ({
  isResolved: Boolean(o.resolved), isOutdated: Boolean(o.outdated), path: o.path ?? 'src/retry.ts',
  line: o.outdated ? null : (o.line ?? 10), originalLine: o.line ?? 10,
  root: { totalCount: last === root ? 1 : 2, nodes: [root] }, last: { nodes: [last] },
});
const page = (nodes, next = null) => JSON.stringify({ data: { rateLimit: { cost: 1, remaining: 4999, resetAt: '2026-12-29T13:00:00Z' }, repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: Boolean(next), endCursor: next }, nodes } } } } });
/**
 * The run's account is run-agent. 301 our reply last; 302 bot, no reply; 303 human, our reply last; 305 bot, its own
 * follow-up only; 309 bot follow-up after our reply (cureskin/releasebook#496); 310 human follow-up after our reply;
 * 311 our second reply after a bot follow-up; 312 resolved with a bot follow-up; 313 outdated, unresolved, bot
 * follow-up; 314 an unknown human reviewer, no reply.
 */
const THREADS = [
  th(c(301, BOT, '**Bug:** Missing timeout on fetch\n\nmore'), c(304, 'run-agent', 'Fixed in abc1234: added a 10 s timeout')),
  th(c(302, BOT, 'Please add a timeout here.'), undefined, { line: 12 }),
  th(c(303, 'ana', 'Why a string here?'), c(307, 'run-agent', 'Not changed: the id is a UUID string'), { path: 'src/api.ts', line: 4 }),
  th(c(305, BOT, 'Unused import'), c(306, BOT, 'Still open on the new head'), { path: 'src/db.ts', line: 2 }),
  th(c(309, BOT, '**Race / Partial write**\n\ndetails'), c(3092, BOT, 'The reply describes a fix for the adoption race but does not resolve the result-write race.\nmore')),
  th(c(310, 'ana', 'Name this better'), c(3102, 'ana', 'Still unclear, see my note')),
  th(c(311, BOT, 'Missing await'), c(3113, 'run-agent', 'Fixed in def5678: awaited the write as well')),
  th(c(312, BOT, 'Old nit'), c(3122, BOT, 'Not fixed yet'), { resolved: true }),
  th(c(313, BOT, 'Stale branch read'), c(3132, BOT, 'The fix does not cover the retry path'), { outdated: true, line: 40 }),
  th(c(314, 'random-reviewer', 'Is this tested?'), undefined, { path: 'src/new.ts', line: 3 }),
];
const NEEDS = [302, 305, 309, 310, 313, 314];
const AWAITING = [301, 303, 311];
const without = (ids) => THREADS.filter((t) => !ids.includes(t.root.nodes[0].databaseId));
const gh1 = (nodes) => () => page(nodes);

test('parsePrKey accepts owner/repo#n only', () => {
  assert.deepEqual(parsePrKey('example-org/api.v2#7'), { owner: 'example-org', name: 'api.v2', repo: 'example-org/api.v2', number: 7, key: 'example-org/api.v2#7' });
  for (const bad of ['api#7', 'example-org/api', 'example-org/api#x', '', null]) assert.equal(parsePrKey(bad), null, String(bad));
});

test('checkThreads: an unresolved thread needs a reply when its last comment is not ours; resolved threads are left out', async () => {
  const calls = [];
  const r = await checkThreads({ key: KEY, selfLogin: 'run-agent', gh: (args) => { calls.push(args); return page(THREADS); } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ['api', 'graphql']);
  assert.equal(calls[0][3], `query=${THREADS_QUERY}`);
  assert.ok(!calls[0].some((a) => /mutation/i.test(a)), 'a query only');
  assert.deepEqual([r.pr, r.complete, r.open, r.answered, r.resolved], [KEY, true, 9, 3, 1]);
  assert.deepEqual(r.unanswered.map((u) => u.id), NEEDS);
  assert.deepEqual(r.awaitingReviewer.map((u) => u.id), AWAITING, 'our reply last: answered, awaiting the reviewer (also our second reply after a follow-up)');
  assert.ok(r.unanswered.every((u) => u.status === 'needs_reply') && r.awaitingReviewer.every((u) => u.status === 'awaiting_reviewer'));
  const byId = Object.fromEntries([...r.unanswered, ...r.awaitingReviewer].map((u) => [u.id, u]));
  assert.deepEqual(byId[309], {
    id: 309, path: 'src/retry.ts', line: 10, author: BOT, title: '**Race / Partial write**', outdated: false, status: 'needs_reply',
    lastId: 3092, lastAuthor: BOT, lastText: 'The reply describes a fix for the adoption race but does not resolve the result-write race.',
  }, 'a bot follow-up after our reply: needs a reply, with the follow-up id and its first line');
  assert.deepEqual([byId[310].lastId, byId[310].lastAuthor], [3102, 'ana'], 'a human follow-up after our reply');
  assert.deepEqual([byId[313].outdated, byId[313].line, byId[313].lastId], [true, 40, 3132], 'outdated but unresolved: still checked, line from originalLine');
  assert.deepEqual([byId[314].author, byId[314].lastId], ['random-reviewer', 314], 'an unknown human reviewer with no reply');
  assert.deepEqual([byId[302].lastId, byId[302].line], [302, 12], 'no reply: the last comment is the root');
  assert.equal(byId[312], undefined, 'resolved with a follow-up: excluded');
});

test('GraphQL drops the [bot] suffix: a Bot author is still never ours, and x equals x[bot]', async () => {
  const bot = (id, body) => ({ databaseId: id, author: { __typename: 'Bot', login: 'pr-agent-csk' }, body });
  const user = (id, login, body) => ({ databaseId: id, author: { __typename: 'User', login }, body });
  const quoting = th(bot(401, '**Bug:** Lost write'), bot(4012, 'Fixed in abc1234 covers the adoption, not the result write.'));
  const ours = th(bot(402, 'Missing await'), user(4022, 'Run-Agent', 'awaited it in def5678'));
  for (const selfLogin of ['run-agent', null]) {
    const r = await checkThreads({ key: KEY, selfLogin, gh: gh1([quoting, ours]) });
    assert.deepEqual(r.unanswered.map((u) => [u.id, u.status, u.author, u.lastAuthor]), [[401, 'needs_reply', BOT, BOT]], `selfLogin ${selfLogin}: a Bot quoting Fixed in needs a reply`);
    assert.deepEqual(r.awaitingReviewer.map((u) => u.id), [402], 'logins compare case-insensitively');
  }
  // a run that posts as a GitHub App: selfLogin with or without [bot] matches the Bot author
  const app = th(user(403, 'ana', 'Why?'), { databaseId: 4032, author: { __typename: 'Bot', login: 'run-app' }, body: 'because' });
  for (const selfLogin of ['run-app', 'run-app[bot]']) {
    assert.deepEqual((await checkThreads({ key: KEY, selfLogin, gh: gh1([app]) })).awaitingReviewer.map((u) => [u.id, u.lastAuthor]), [[403, 'run-app[bot]']], selfLogin);
  }
});

test('threadStatus and isOurs: who counts as us', () => {
  const t = (author, last) => ({ id: 1, author, body: 'x', last });
  // without selfLogin: a reply by someone other than the root author, never a [bot]
  assert.equal(isOurs({ id: 2, author: 'me', body: 'ok' }, t(BOT)), true);
  assert.equal(isOurs({ id: 2, author: BOT, body: 'ok' }, t('ana')), false, 'a bot is never us without selfLogin');
  assert.equal(isOurs({ id: 1, author: 'me', body: 'x' }, t('me')), false, 'the root alone is not a reply');
  assert.equal(isOurs({ id: 2, author: 'ana', body: 'Moved to T9: tracked there' }, t('ana')), true, 'a run sharing the reviewer account: its answer counts');
  // with selfLogin: our account, or a non-bot answer; a bot quoting our answer is not us
  assert.equal(isOurs({ id: 2, author: 'someone-else', body: 'agree' }, t(BOT), 'run-agent'), false);
  assert.equal(isOurs({ id: 2, author: BOT, body: 'Your Fixed in abc1234 reply misses the race' }, t(BOT), 'run-agent'), false);
  assert.equal(isOurs({ id: 1, author: 'run-agent', body: 'x' }, t('run-agent'), 'run-agent'), true, 'a thread we opened awaits the reviewer');
  assert.equal(isOurs({ id: 2, author: null, body: 'Fixed in a' }, t(BOT), 'run-agent'), false, 'a deleted account is not us');
  assert.deepEqual(threadStatus([]), { open: 0, resolved: 0, needsReply: [], awaitingReviewer: [] });
  const legacy = threadStatus([{ id: 5, author: BOT, body: 'x' }], { selfLogin: 'run-agent' });
  assert.deepEqual([legacy.needsReply[0].lastId, legacy.needsReply[0].status], [5, 'needs_reply'], 'a thread without last falls back to its root');
});

test('checkThreads follows every page past 100 threads and marks a cut-off read incomplete', async () => {
  const first = Array.from({ length: 100 }, (_, i) => th(c(1000 + i, BOT, `Nit ${i}`), c(5000 + i, 'run-agent', `Fixed in abc: nit ${i}`)));
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    return args.some((a) => a === 'after=CUR100') ? page([th(c(2000, 'ana', 'One more'), c(2001, 'ana', 'ping'))]) : page(first, 'CUR100');
  };
  const r = await checkThreads({ key: KEY, selfLogin: 'run-agent', gh });
  assert.equal(calls.length, 2);
  assert.equal(calls[1][3], `query=${THREADS_PAGE_QUERY}`);
  assert.deepEqual([r.complete, r.open, r.answered, r.unanswered.map((u) => [u.id, u.lastId])], [true, 101, 100, [[2000, 2001]]]);
  const endless = (args) => (args.some((a) => a.startsWith('after=')) ? page([], 'more') : page(first, 'more'));
  const cut = await checkThreads({ key: KEY, selfLogin: 'run-agent', gh: endless });
  assert.equal(cut.complete, false, `stops after ${MAX_PAGES} follow-up pages`);
  await assert.rejects(checkThreads({ key: KEY, gh: () => JSON.stringify({ data: { repository: { pullRequest: null } } }) }), /example-org\/api#7: pull request not found/);
});

test('checkThreads writes its result file; fixRoundThreadErrors holds a fix round until every thread ends with our reply', async (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261228-100000-abcdef' });
  const tracker = (fixing, extra = {}) => writeJson(path.join(dir, 'artifacts', 'pr-tracker.json'), { prs: { [KEY]: { state: 'open', developer: 'api-developer', fixing, ...extra } } });
  const since = '2026-12-28T10:00:00.000Z';
  tracker({ since, items: [302] });
  const errs = () => fixRoundThreadErrors(dir, 'api-developer', 'done');
  assert.match(errs()[0], /example-org\/api#7: fix round without a thread check\. Run R\/bin\/b2a pr-threads 20261228-100000-abcdef example-org\/api#7, reply in each unanswered thread with gh api repos\/example-org\/api\/pulls\/7\/comments\/<id>\/replies -f body="Fixed in <sha>: <what changed>"/);

  const two = gh1([...without(NEEDS), THREADS[1], THREADS[4]]);
  const old = await checkThreads({ runDir: dir, key: KEY, selfLogin: 'run-agent', gh: two, now: () => Date.parse(since) - 60000 });
  assert.deepEqual([old.pr, old.answered, old.unanswered.map((u) => u.id)], [KEY, 3, [302, 309]]);
  assert.match(errs()[0], /older than this fix round/);
  await checkThreads({ runDir: dir, key: KEY, selfLogin: 'run-agent', gh: two, now: () => Date.parse(since) + 60000 });
  assert.deepEqual(JSON.parse(fs.readFileSync(threadsFile(dir, KEY), 'utf8')).unanswered.map((u) => u.id), [302, 309]);
  assert.match(errs()[0], /2 unresolved review thread\(s\) whose last comment is not yours \(ids 302, 309 \(last 3092 by pr-agent-csk\[bot\]\)\)\. A PR comment does not count: read the last comment/);
  const replied = [...without(NEEDS), th(c(302, BOT, 'Please add a timeout here.'), c(3021, 'run-agent', 'Fixed in def5678: timeout added')), th(c(309, BOT, 'Race'), c(3093, 'run-agent', 'Fixed in def5678: result write retried'))];
  await checkThreads({ runDir: dir, key: KEY, selfLogin: 'run-agent', gh: gh1(replied), now: () => Date.parse(since) + 120000 });
  assert.deepEqual(errs(), []);
  writeJson(threadsFile(dir, KEY), { ...JSON.parse(fs.readFileSync(threadsFile(dir, KEY), 'utf8')), complete: false });
  assert.match(errs()[0], /did not read every review thread/);

  // only this developer's open PRs in a fix round; with several, the ones its message names
  fs.rmSync(threadsFile(dir, KEY));
  assert.deepEqual(fixRoundThreadErrors(dir, 'ui-developer', 'done'), [], 'another lane');
  tracker(null);
  assert.deepEqual(errs(), [], 'no fix round');
  tracker({ since }, { state: 'MERGED' });
  assert.deepEqual(errs(), [], 'merged: the fixes go to a follow-up PR');
  writeJson(path.join(dir, 'artifacts', 'pr-tracker.json'), { prs: {
    [KEY]: { state: 'open', developer: 'api-developer', fixing: { since } },
    'example-org/api#8': { state: 'open', developer: 'api-developer', fixing: { since } },
  } });
  assert.equal(fixRoundThreadErrors(dir, 'api-developer', 'Fixed https://github.com/example-org/api/pull/8').length, 1);
  assert.match(fixRoundThreadErrors(dir, 'api-developer', 'api#8 fixed')[0], /example-org\/api#8/);
  assert.equal(fixRoundThreadErrors(dir, 'api-developer', 'done').length, 2, 'none named: both checked');
  fs.writeFileSync(path.join(dir, 'artifacts', 'pr-tracker.json'), '{not json');
  assert.deepEqual(errs(), [], 'an unreadable tracker checks nothing');
});

test('artifact-check refuses a developer done result while its fix-round PR has a thread without a reply', async (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261228-100000-abcdef' });
  writeJson(path.join(dir, 'artifacts', 'pr-tracker.json'), { prs: { [KEY]: { state: 'open', developer: 'developer', fixing: { since: '2020-01-01T00:00:00.000Z' } } } });
  writeJson(path.join(dir, 'artifacts', 'task-result-T1.json'), { taskId: 'T1', branch: 'b2a/r/T1', status: 'done', filesChanged: [], tests: { passed: true, command: 'npm test' } });
  const msg = (status) => `\`\`\`json\n${JSON.stringify({ status, outputs: ['artifacts/task-result-T1.json'], summary: 'fixed', ...(status === 'blocked' ? { questions: [{ id: 'q1', question: '?' }] } : {}) })}\n\`\`\``;
  const ev = (status, agent = 'brief2app:delivery:developer') => artifactDecide({ hook_event_name: 'SubagentStop', agent_type: agent, last_assistant_message: msg(status), cwd: root });
  const held = ev('done');
  assert.equal(JSON.parse(held.stdout).decision, 'block');
  assert.match(JSON.parse(held.stdout).reason, /example-org\/api#7: fix round without a thread check/);
  assert.equal(ev('blocked').stdout, '', 'a blocked result is not held');
  await checkThreads({ runDir: dir, key: KEY, selfLogin: 'run-agent', gh: gh1(without(NEEDS)) });
  assert.equal(ev('done').stdout, '', 'every unresolved thread ends with our reply');
});

test('pr-threads CLI: JSON result, exit 2 while a thread needs a reply, usage errors', (t) => {
  const root = tmpProject(t);
  const run = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(run.code, 0, run.stderr);
  const { runId, runDir } = run.json;
  const binDir = path.join(root, 'fakebin');
  const data = write(path.join(root, 'threads.json'), page(THREADS));
  write(path.join(binDir, 'gh'), `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst a = process.argv.slice(2);\nif (a[0] !== 'api' || a[1] !== 'graphql' || !a.includes('owner=example-org') || !a.includes('name=api') || !a.includes('number=7')) { console.error('unexpected gh ' + a.join(' ')); process.exit(1); }\nprocess.stdout.write(fs.readFileSync(${JSON.stringify(data)}, 'utf8'));\n`);
  fs.chmodSync(path.join(binDir, 'gh'), 0o755);
  const env = { PATH: `${binDir}${path.delimiter}${process.env.PATH}` };
  const r = cli(root, ['pr-threads', runId, KEY], env);
  assert.equal(r.code, EXIT_UNANSWERED, r.stderr);
  // no selfLogin configured: a reply by someone other than the root author (never a bot) counts as ours
  assert.deepEqual([r.json.pr, r.json.open, r.json.answered, r.json.unanswered.map((u) => u.id)], [KEY, 9, 3, NEEDS]);
  assert.ok(fs.existsSync(threadsFile(runDir, KEY)));
  fs.writeFileSync(data, page(without(NEEDS)));
  const ok = cli(root, ['pr-threads', runId, KEY], env);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual([ok.json.unanswered, ok.json.awaitingReviewer.map((u) => u.id)], [[], AWAITING]);
  for (const bad of [[runId], [runId, 'api#7'], [runId, KEY, 'extra']]) {
    const u = cli(root, ['pr-threads', ...bad], env);
    assert.equal(u.code, 64, bad.join(' '));
    assert.match(u.stderr, /usage: pr-threads <runId> <owner\/repo#n>/);
  }
  assert.match(cli(root, ['help']).stdout, /pr-threads <runId> <owner\/repo#n>/);
});
