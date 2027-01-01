import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, cli, write, FIX } from './helpers.mjs';
import * as st from '../lib/core/run/state.mjs';
import { writeJson } from '../lib/util/fsutil.mjs';
import {
  parsePrKey, threadStatus, checkThreads, resolveThread, RESOLVE_MUTATION, threadsFile, fixRoundThreadErrors, EXIT_UNANSWERED,
} from '../lib/core/delivery/pr-threads.mjs';
import { isOurs } from '../lib/core/delivery/pr-digest.mjs';
import { THREADS_QUERY, THREADS_PAGE_QUERY, MAX_PAGES } from '../lib/core/delivery/pr-query.mjs';
import { artifactCheck as artifactDecide } from '../lib/hosts/claude-code/hook-shim.mjs';
import { checkCommand } from '../lib/policy/rules/git/command.mjs';

const KEY = 'example-org/api#7';
const BOT = 'pr-agent-csk[bot]';
const c = (id, login, body) => ({ databaseId: id, author: login ? { login } : null, body });
/** One reviewThreads node as the GraphQL query returns it: its node id, its root and its last comment. */
const th = (root, last = root, o = {}) => ({
  id: `PRRT_${root.databaseId}`, isResolved: Boolean(o.resolved), isOutdated: Boolean(o.outdated), path: o.path ?? 'src/retry.ts',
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
const ROR = [302, 305, 309, 310, 313, 314];
const WAITING = [301, 303, 311];
const without = (ids) => THREADS.filter((t) => !ids.includes(t.root.nodes[0].databaseId));
const gh1 = (nodes) => () => page(nodes);

test('threadStatus: a CodeRabbit-shaped body gives a readable title and last text, never its hidden marker', () => {
  const body = (title) => `<!-- coderabbit-ai-generated:v1 -->\n_⚠️ Potential issue_ | _🟠 Major_\n\n**${title}**\n\n<details>\n<summary>🧩 Analysis chain</summary>\n\ntext\n</details>`;
  const [u] = threadStatus([{ id: 1, threadId: 'PRRT_1', author: 'coderabbitai[bot]', body: body('Missing timeout on fetch.'), last: { id: 2, author: 'coderabbitai[bot]', body: body('Still missing.') } }], { selfLogin: 'run-agent' }).unresolved;
  assert.equal(u.title, '**Missing timeout on fetch.**');
  assert.equal(u.lastText, '**Still missing.**');
});

test('parsePrKey accepts owner/repo#n only', () => {
  assert.deepEqual(parsePrKey('example-org/api.v2#7'), { owner: 'example-org', name: 'api.v2', repo: 'example-org/api.v2', number: 7, key: 'example-org/api.v2#7' });
  for (const bad of ['api#7', 'example-org/api', 'example-org/api#x', '', null]) assert.equal(parsePrKey(bad), null, String(bad));
});

test('checkThreads: only a resolved thread is done; every unresolved thread is listed with reply_or_resolve or wait', async () => {
  const calls = [];
  const r = await checkThreads({ key: KEY, selfLogin: 'run-agent', gh: (args) => { calls.push(args); return page(THREADS); } });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ['api', 'graphql']);
  assert.equal(calls[0][3], `query=${THREADS_QUERY}`);
  assert.ok(!calls[0].some((a) => /mutation/i.test(a)), 'a query only');
  assert.deepEqual([r.pr, r.complete, r.open, r.resolved, r.replyOrResolve, r.wait], [KEY, true, 9, 1, 6, 3], 'every unresolved thread counts as open');
  assert.deepEqual(r.unresolved.map((u) => u.id), [...ROR, ...WAITING].sort((a, b) => a - b));
  assert.deepEqual(r.unanswered.map((u) => u.id), ROR, 'unanswered: the reply_or_resolve subset');
  assert.deepEqual(r.unresolved.filter((u) => u.action === 'wait').map((u) => u.id), WAITING, 'our reply last: wait (also our second reply after a follow-up), still open');
  assert.ok(r.unanswered.every((u) => u.action === 'reply_or_resolve'));
  assert.equal('answered' in r, false, 'answered is no pass condition any more');
  const byId = Object.fromEntries(r.unresolved.map((u) => [u.id, u]));
  assert.deepEqual(byId[309], {
    id: 309, threadId: 'PRRT_309', path: 'src/retry.ts', line: 10, author: BOT, title: '**Race / Partial write**', outdated: false,
    lastId: 3092, lastAuthor: BOT, lastText: 'The reply describes a fix for the adoption race but does not resolve the result-write race.', action: 'reply_or_resolve',
  }, 'a bot follow-up after our reply: reply_or_resolve, with the follow-up id and its first line');
  assert.deepEqual([byId[310].lastId, byId[310].lastAuthor], [3102, 'ana'], 'a human follow-up after our reply');
  assert.deepEqual([byId[313].outdated, byId[313].line, byId[313].lastId], [true, 40, 3132], 'outdated but unresolved: still checked, line from originalLine');
  assert.deepEqual([byId[314].author, byId[314].lastId], ['random-reviewer', 314], 'an unknown human reviewer with no reply');
  assert.deepEqual([byId[302].lastId, byId[302].line], [302, 12], 'no reply: the last comment is the root');
  assert.equal(byId[312], undefined, 'resolved, even with a follow-up: done');
  assert.equal(byId[301].action, 'wait');
});

test('GraphQL drops the [bot] suffix: a Bot author is still never ours, and x equals x[bot]', async () => {
  const bot = (id, body) => ({ databaseId: id, author: { __typename: 'Bot', login: 'pr-agent-csk' }, body });
  const user = (id, login, body) => ({ databaseId: id, author: { __typename: 'User', login }, body });
  const quoting = th(bot(401, '**Bug:** Lost write'), bot(4012, 'Fixed in abc1234 covers the adoption, not the result write.'));
  const ours = th(bot(402, 'Missing await'), user(4022, 'Run-Agent', 'awaited it in def5678'));
  for (const selfLogin of ['run-agent', null]) {
    const r = await checkThreads({ key: KEY, selfLogin, gh: gh1([quoting, ours]) });
    assert.deepEqual(r.unanswered.map((u) => [u.id, u.action, u.author, u.lastAuthor]), [[401, 'reply_or_resolve', BOT, BOT]], `selfLogin ${selfLogin}: a Bot quoting Fixed in is never ours`);
    assert.deepEqual(r.unresolved.filter((u) => u.action === 'wait').map((u) => u.id), [402], 'logins compare case-insensitively');
  }
  // a run that posts as a GitHub App: selfLogin with or without [bot] matches the Bot author
  const app = th(user(403, 'ana', 'Why?'), { databaseId: 4032, author: { __typename: 'Bot', login: 'run-app' }, body: 'because' });
  for (const selfLogin of ['run-app', 'run-app[bot]']) {
    assert.deepEqual((await checkThreads({ key: KEY, selfLogin, gh: gh1([app]) })).unresolved.map((u) => [u.id, u.lastAuthor, u.action]), [[403, 'run-app[bot]', 'wait']], selfLogin);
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
  assert.equal(isOurs({ id: 1, author: 'run-agent', body: 'x' }, t('run-agent'), 'run-agent'), true, 'a thread we opened waits for the reviewer');
  assert.equal(isOurs({ id: 2, author: null, body: 'Fixed in a' }, t(BOT), 'run-agent'), false, 'a deleted account is not us');
  assert.deepEqual(threadStatus([]), { open: 0, resolved: 0, unresolved: [], replyOrResolve: [], wait: [] });
  const legacy = threadStatus([{ id: 5, author: BOT, body: 'x' }], { selfLogin: 'run-agent' });
  assert.deepEqual([legacy.replyOrResolve[0].lastId, legacy.replyOrResolve[0].action, legacy.replyOrResolve[0].threadId], [5, 'reply_or_resolve', null], 'a thread without last falls back to its root');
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
  assert.deepEqual([r.complete, r.open, r.wait, r.unanswered.map((u) => [u.id, u.lastId])], [true, 101, 100, [[2000, 2001]]]);
  const endless = (args) => (args.some((a) => a.startsWith('after=')) ? page([], 'more') : page(first, 'more'));
  const cut = await checkThreads({ key: KEY, selfLogin: 'run-agent', gh: endless });
  assert.equal(cut.complete, false, `stops after ${MAX_PAGES} follow-up pages`);
  await assert.rejects(checkThreads({ key: KEY, gh: () => JSON.stringify({ data: { repository: { pullRequest: null } } }) }), /example-org\/api#7: pull request not found/);
});

test('checkThreads writes its result file; fixRoundThreadErrors holds a fix round until no reply_or_resolve thread is left', async (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261228-100000-abcdef' });
  const tracker = (fixing, extra = {}) => writeJson(path.join(dir, 'artifacts', 'pr-tracker.json'), { prs: { [KEY]: { state: 'open', developer: 'api-developer', fixing, ...extra } } });
  const since = '2026-12-28T10:00:00.000Z';
  tracker({ since, items: [302] });
  const errs = () => fixRoundThreadErrors(dir, 'api-developer', 'done');
  assert.match(errs()[0], /example-org\/api#7: fix round without a thread check\. Run R\/bin\/b2a pr-threads 20261228-100000-abcdef example-org\/api#7, handle each reply_or_resolve thread: gh api repos\/example-org\/api\/pulls\/7\/comments\/<id>\/replies -f body="Fixed in <sha>: <what changed>"/);
  assert.match(errs()[0], /or R\/bin\/b2a resolve-thread 20261228-100000-abcdef example-org\/api#7 <id> --reason "accepted: <what the reviewer said>" when the reviewer accepted the change/);

  const two = gh1([...without(ROR), THREADS[1], THREADS[4]]);
  const old = await checkThreads({ runDir: dir, key: KEY, selfLogin: 'run-agent', gh: two, now: () => Date.parse(since) - 60000 });
  assert.deepEqual([old.pr, old.wait, old.unanswered.map((u) => u.id)], [KEY, 3, [302, 309]]);
  assert.match(errs()[0], /older than this fix round/);
  await checkThreads({ runDir: dir, key: KEY, selfLogin: 'run-agent', gh: two, now: () => Date.parse(since) + 60000 });
  assert.deepEqual(JSON.parse(fs.readFileSync(threadsFile(dir, KEY), 'utf8')).unanswered.map((u) => u.id), [302, 309]);
  assert.match(errs()[0], /2 unresolved review thread\(s\) whose last comment is not yours \(reply_or_resolve; ids 302, 309 \(last 3092 by pr-agent-csk\[bot\]\)\)\. Read each last comment, then gh api/);
  const replied = [...without(ROR), th(c(302, BOT, 'Please add a timeout here.'), c(3021, 'run-agent', 'Fixed in def5678: timeout added')), th(c(309, BOT, 'Race'), c(3093, 'run-agent', 'Fixed in def5678: result write retried'))];
  await checkThreads({ runDir: dir, key: KEY, selfLogin: 'run-agent', gh: gh1(replied), now: () => Date.parse(since) + 120000 });
  assert.deepEqual(errs(), [], 'wait threads are the reviewer\'s turn: they do not hold the developer');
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
  await checkThreads({ runDir: dir, key: KEY, selfLogin: 'run-agent', gh: gh1(without(ROR)) });
  assert.equal(ev('done').stdout, '', 'no reply_or_resolve thread left');
});

test('pr-threads CLI: JSON result, exit 2 while any thread is unresolved, usage errors', (t) => {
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
  assert.deepEqual([r.json.pr, r.json.open, r.json.wait, r.json.unanswered.map((u) => u.id)], [KEY, 9, 3, ROR]);
  assert.ok(fs.existsSync(threadsFile(runDir, KEY)));
  fs.writeFileSync(data, page(without(ROR)));
  const waiting = cli(root, ['pr-threads', runId, KEY], env);
  assert.equal(waiting.code, EXIT_UNANSWERED, 'threads ending with our reply still block until resolved');
  assert.deepEqual([waiting.json.unanswered, waiting.json.unresolved.map((u) => u.action)], [[], ['wait', 'wait', 'wait']]);
  fs.writeFileSync(data, page(THREADS.map((x) => ({ ...x, isResolved: true }))));
  const ok = cli(root, ['pr-threads', runId, KEY], env);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual([ok.json.open, ok.json.resolved, ok.json.unresolved], [0, 10, []]);
  for (const bad of [[runId], [runId, 'api#7'], [runId, KEY, 'extra']]) {
    const u = cli(root, ['pr-threads', ...bad], env);
    assert.equal(u.code, 64, bad.join(' '));
    assert.match(u.stderr, /usage: pr-threads <runId> <owner\/repo#n>/);
  }
  assert.match(cli(root, ['help']).stdout, /pr-threads <runId> <owner\/repo#n>/);
});

test('resolveThread: only a tracked PR, only an unresolved thread whose last comment is the reviewer\'s; sends the mutation and logs it', async (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261229-100000-abcdef' });
  writeJson(path.join(dir, 'artifacts', 'pr-tracker.json'), { prs: { [KEY]: { state: 'open', developer: 'api-developer' } } });
  const calls = [];
  const isMutation = (args) => args.some((a) => a.startsWith('query=mutation'));
  const gh = (args) => {
    calls.push(args);
    return isMutation(args) ? JSON.stringify({ data: { resolveReviewThread: { thread: { id: args.at(-1).slice('threadId='.length), isResolved: true } } } }) : page(THREADS);
  };
  const go = (target, extra = {}) => resolveThread({ runDir: dir, key: KEY, target, reason: 'accepted: bot confirmed the fix', selfLogin: 'run-agent', gh, now: () => Date.parse('2026-12-29T10:00:00Z'), ...extra });

  // by GraphQL thread id
  const r = await go('PRRT_309');
  assert.deepEqual(r, { pr: KEY, id: 309, threadId: 'PRRT_309', resolved: true, reason: 'accepted: bot confirmed the fix', lastId: 3092, lastAuthor: BOT });
  assert.deepEqual(calls.at(-1), ['api', 'graphql', '-f', `query=${RESOLVE_MUTATION}`, '-f', 'threadId=PRRT_309']);
  assert.match(RESOLVE_MUTATION, /^mutation ResolveThread\(\$threadId: ID!\) \{\n {2}resolveReviewThread\(input: \{ threadId: \$threadId \}\)/);
  // by root review-comment id, mapped to its thread id
  assert.equal((await go('310')).threadId, 'PRRT_310');
  assert.equal(calls.at(-1).at(-1), 'threadId=PRRT_310');
  const log = fs.readFileSync(path.join(dir, 'logs', 'orchestrator.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(log.filter((e) => e.event === 'review-thread-resolved').map((e) => [e.ts, e.runId, e.pr, e.id, e.threadId, e.reason]), [
    ['2026-12-29T10:00:00.000Z', '20261229-100000-abcdef', KEY, 309, 'PRRT_309', 'accepted: bot confirmed the fix'],
    ['2026-12-29T10:00:00.000Z', '20261229-100000-abcdef', KEY, 310, 'PRRT_310', 'accepted: bot confirmed the fix'],
  ]);

  // refusals send no mutation
  calls.length = 0;
  await assert.rejects(go('301'), /the last comment of thread 301 \(304\) is ours: resolve a thread only after the reviewer accepted the change/);
  await assert.rejects(go('PRRT_311'), /is ours/, 'our second reply after a follow-up: wait, never resolve');
  await assert.rejects(go('312'), /thread 312 is already resolved/);
  await assert.rejects(go('999'), /no review thread 999/);
  await assert.rejects(go('PRRT_309', { key: 'example-org/api#8' }), /example-org\/api#8 is not in this run's pr-tracker\.json/);
  await assert.rejects(go('PRRT_309', { reason: '  ' }), /needs --reason/);
  assert.equal(calls.some(isMutation), false);
  // GitHub errors and a thread left unresolved are reported
  const answer = (body) => (a) => (isMutation(a) ? JSON.stringify(body) : page(THREADS));
  await assert.rejects(go('PRRT_309', { gh: answer({ errors: [{ message: 'Resource not accessible by integration' }] }) }), /graphql: Resource not accessible by integration/);
  await assert.rejects(go('PRRT_309', { gh: answer({ data: { resolveReviewThread: { thread: { isResolved: false } } } }) }), /GitHub did not resolve thread 309/);
});

test('resolveThread: an improve/* PR of the improvement target is allowed without a tracker entry, any other is refused', async (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261231-100000-abcdef' });
  const key = 'up/brief2app#128';
  const heads = { 128: 'improve/20261231-fix', 129: 'feature/x' };
  const gh = (args) => {
    if (args[0] === 'pr') return heads[args[2]] ?? (() => { throw new Error('no such PR'); })();
    return args.some((a) => a.startsWith('query=mutation')) ? JSON.stringify({ data: { resolveReviewThread: { thread: { isResolved: true } } } }) : page(THREADS);
  };
  const go = (k, improveRepos) => resolveThread({ runDir: dir, key: k, target: '309', reason: 'accepted: fine', selfLogin: 'run-agent', gh, improveRepos });
  assert.equal((await go(key, new Set(['up/brief2app']))).resolved, true);
  await assert.rejects(go('up/brief2app#129', new Set(['up/brief2app'])), /not in this run's pr-tracker\.json/);
  await assert.rejects(go('up/brief2app#130', new Set(['up/brief2app'])), /not in this run's pr-tracker\.json/);
  await assert.rejects(go(key, new Set()), /not in this run's pr-tracker\.json/);
  await assert.rejects(go('evil/brief2app#128', new Set(['up/brief2app'])), /not in this run's pr-tracker\.json/);
});

test('resolve-thread CLI: resolves through gh, usage errors, refusals exit 1', (t) => {
  const root = tmpProject(t);
  const run = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(run.code, 0, run.stderr);
  const { runId, runDir } = run.json;
  writeJson(path.join(runDir, 'artifacts', 'pr-tracker.json'), { prs: { [KEY]: { state: 'open' } } });
  const binDir = path.join(root, 'fakebin');
  const data = write(path.join(root, 'threads.json'), page(THREADS));
  const seen = path.join(root, 'mutations.txt');
  write(path.join(binDir, 'gh'), `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst a = process.argv.slice(2);\nif (a[0] !== 'api' || a[1] !== 'graphql') process.exit(1);\nif (a[3].startsWith('query=mutation')) { fs.appendFileSync(${JSON.stringify(seen)}, a[5] + '\\n'); process.stdout.write(JSON.stringify({ data: { resolveReviewThread: { thread: { isResolved: true } } } })); }\nelse process.stdout.write(fs.readFileSync(${JSON.stringify(data)}, 'utf8'));\n`);
  fs.chmodSync(path.join(binDir, 'gh'), 0o755);
  const env = { PATH: `${binDir}${path.delimiter}${process.env.PATH}` };
  const ok = cli(root, ['resolve-thread', runId, KEY, '309', '--reason', 'accepted: fix confirmed'], env);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual([ok.json.id, ok.json.threadId, ok.json.resolved], [309, 'PRRT_309', true]);
  assert.equal(fs.readFileSync(seen, 'utf8'), 'threadId=PRRT_309\n');
  const ours = cli(root, ['resolve-thread', runId, KEY, '301', '--reason', 'accepted'], env);
  assert.equal(ours.code, 1);
  assert.match(ours.stderr, /is ours/);
  for (const bad of [[runId, KEY, '309'], [runId, KEY, '--reason', 'x'], [runId, 'api#7', '309', '--reason', 'x'], [runId, KEY, '309', '--reason', ' ']]) {
    const u = cli(root, ['resolve-thread', ...bad], env);
    assert.equal(u.code, 64, bad.join(' '));
    assert.match(u.stderr, /usage: resolve-thread <runId> <owner\/repo#n> <threadId\|rootCommentId> --reason/);
  }
  assert.match(cli(root, ['help']).stdout, /resolve-thread <runId> <owner\/repo#n>/);
});

test('git guard: resolve-thread through the run wrapper is allowed; a shell gh api graphql mutation stays denied', () => {
  const ctx = { cwd: '/ws/api', projectRepos: new Set(['example-org/api']), improveRepos: new Set(), exec: () => { throw new Error('not a git repository'); } };
  assert.equal(checkCommand('R/bin/b2a resolve-thread 20261229-100000-abcdef example-org/api#7 309 --reason "accepted: fix confirmed"', ctx), null);
  assert.match(checkCommand('gh api graphql -f query=\'mutation { resolveReviewThread(input: {threadId: "PRRT_1"}) { thread { id } } }\'', ctx), /not allowed/);
});
