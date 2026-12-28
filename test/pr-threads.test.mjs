import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, cli, write, FIX } from './helpers.mjs';
import * as st from '../lib/state.mjs';
import { writeJson } from '../lib/fsutil.mjs';
import {
  parsePrKey, threadReplies, fetchReviewComments, checkThreads, threadsFile, fixRoundThreadErrors, EXIT_UNANSWERED,
} from '../lib/pr-threads.mjs';
import { decide as artifactDecide } from '../hooks/scripts/artifact-check.mjs';

const KEY = 'example-org/api#7';
/** Review comments as the thread check's `--jq` prints them: root 301 (bot, answered), 302 (bot, open), 303 (human, answered by the run), 305 (bot, its own follow-up only). */
const COMMENTS = [
  { id: 301, in_reply_to_id: null, login: 'pr-agent-csk[bot]', path: 'src/retry.ts', line: 10, body: '**Bug:** Missing timeout on fetch\n\nmore' },
  { id: 302, in_reply_to_id: null, login: 'pr-agent-csk[bot]', path: 'src/retry.ts', line: null, original_line: 12, body: 'Please add a timeout here.' },
  { id: 303, in_reply_to_id: null, login: 'ana', path: 'src/api.ts', line: 4, body: 'Why a string here?' },
  { id: 304, in_reply_to_id: 301, login: 'run-agent', path: 'src/retry.ts', line: 10, body: 'Fixed in abc1234: added a 10 s timeout' },
  { id: 305, in_reply_to_id: null, login: 'pr-agent-csk[bot]', path: 'src/db.ts', line: 2, body: 'Unused import' },
  { id: 306, in_reply_to_id: 305, login: 'pr-agent-csk[bot]', path: 'src/db.ts', line: 2, body: 'Still open on the new head' },
  { id: 307, in_reply_to_id: 303, login: 'run-agent', path: 'src/api.ts', line: 4, body: 'Not changed: the id is a UUID string' },
];
const jsonl = (list) => `${list.map((c) => JSON.stringify(c)).join('\n')}\n`;

test('parsePrKey accepts owner/repo#n only', () => {
  assert.deepEqual(parsePrKey('example-org/api.v2#7'), { owner: 'example-org', name: 'api.v2', repo: 'example-org/api.v2', number: 7, key: 'example-org/api.v2#7' });
  for (const bad of ['api#7', 'example-org/api', 'example-org/api#x', '', null]) assert.equal(parsePrKey(bad), null, String(bad));
});

test('threadReplies lists root comments without a reply in their own thread', () => {
  const r = threadReplies(COMMENTS);
  assert.equal(r.answered, 2);
  assert.deepEqual(r.unanswered, [
    { id: 302, path: 'src/retry.ts', line: 12, author: 'pr-agent-csk[bot]', title: 'Please add a timeout here.' },
    { id: 305, path: 'src/db.ts', line: 2, author: 'pr-agent-csk[bot]', title: 'Unused import' },
  ], 'a reply by the root author itself does not answer it');
  // selfLogin: only the run's account answers, unless the reply is an answer (Fixed in, Not changed, Moved to)
  const self = threadReplies([...COMMENTS, { id: 308, in_reply_to_id: 302, login: 'someone-else', body: 'agree' }], { selfLogin: 'run-agent' });
  assert.deepEqual(self.unanswered.map((u) => u.id), [302, 305]);
  // a run sharing the reviewer's account: its own answer counts
  const shared = threadReplies([{ id: 1, login: 'ana', body: 'x' }, { id: 2, in_reply_to_id: 1, login: 'ana', body: 'Moved to T9: tracked there' }]);
  assert.deepEqual([shared.answered, shared.unanswered], [1, []]);
  // a reply must come after its root; an issue comment id never appears here
  assert.deepEqual(threadReplies([{ id: 9, login: 'bot', body: 'x' }, { id: 8, in_reply_to_id: 9, login: 'me', body: 'Fixed in a' }]).unanswered.map((u) => u.id), [9]);
  assert.deepEqual(threadReplies([]), { unanswered: [], answered: 0 });
  assert.deepEqual(threadReplies([{ id: 1, user: { login: 'bot' }, body: 'x' }, { id: 2, in_reply_to_id: 1, user: { login: 'me' }, body: 'ok' }]).answered, 1, 'REST user.login also read');
});

test('fetchReviewComments makes one paginated GET and reads one object per line', () => {
  const calls = [];
  const gh = (args) => { calls.push(args); return jsonl(COMMENTS.slice(0, 2)); };
  assert.deepEqual(fetchReviewComments({ repo: 'example-org/api', number: 7 }, gh).map((c) => c.id), [301, 302]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 3), ['api', '--paginate', 'repos/example-org/api/pulls/7/comments?per_page=100']);
  assert.equal(calls[0][3], '--jq');
  assert.ok(!calls[0].some((a) => /^-[fFX]$|--method|--input|--field|graphql/.test(a)), 'a GET only');
});

test('checkThreads writes its result file; fixRoundThreadErrors holds a fix round until every thread has a reply', (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261228-100000-abcdef' });
  const tracker = (fixing, extra = {}) => writeJson(path.join(dir, 'artifacts', 'pr-tracker.json'), { prs: { [KEY]: { state: 'open', developer: 'api-developer', fixing, ...extra } } });
  const since = '2026-12-28T10:00:00.000Z';
  tracker({ since, items: [302] });
  const errs = () => fixRoundThreadErrors(dir, 'api-developer', 'done');
  assert.match(errs()[0], /example-org\/api#7: fix round without a thread check\. Run R\/bin\/b2a pr-threads 20261228-100000-abcdef example-org\/api#7, reply in each unanswered thread with gh api repos\/example-org\/api\/pulls\/7\/comments\/<id>\/replies -f body="Fixed in <sha>: <what changed>"/);

  const old = checkThreads({ runDir: dir, key: KEY, gh: () => jsonl(COMMENTS), now: () => Date.parse(since) - 60000 });
  assert.deepEqual([old.pr, old.answered, old.unanswered.map((u) => u.id)], [KEY, 2, [302, 305]]);
  assert.match(errs()[0], /older than this fix round/);
  checkThreads({ runDir: dir, key: KEY, gh: () => jsonl(COMMENTS), now: () => Date.parse(since) + 60000 });
  assert.deepEqual(JSON.parse(fs.readFileSync(threadsFile(dir, KEY), 'utf8')).unanswered.map((u) => u.id), [302, 305]);
  assert.match(errs()[0], /2 review thread\(s\) without a reply in the thread \(ids 302, 305\)\. A PR comment does not count/);
  const replied = [...COMMENTS, { id: 310, in_reply_to_id: 302, login: 'run-agent', body: 'Fixed in def5678: timeout added' }, { id: 311, in_reply_to_id: 305, login: 'run-agent', body: 'Fixed in def5678: import removed' }];
  checkThreads({ runDir: dir, key: KEY, gh: () => jsonl(replied), now: () => Date.parse(since) + 120000 });
  assert.deepEqual(errs(), []);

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

test('artifact-check refuses a developer done result while its fix-round PR has a thread without a reply', (t) => {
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
  checkThreads({ runDir: dir, key: KEY, gh: () => jsonl(COMMENTS.filter((c) => c.id !== 302 && c.id !== 305)) });
  assert.equal(ev('done').stdout, '', 'every thread answered');
});

test('pr-threads CLI: JSON result, exit 2 while a thread has no reply, usage errors', (t) => {
  const root = tmpProject(t);
  const run = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(run.code, 0, run.stderr);
  const { runId, runDir } = run.json;
  const binDir = path.join(root, 'fakebin');
  const data = write(path.join(root, 'comments.jsonl'), jsonl(COMMENTS));
  write(path.join(binDir, 'gh'), `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst a = process.argv.slice(2);\nif (a[0] !== 'api' || a[1] !== '--paginate' || a[2] !== 'repos/example-org/api/pulls/7/comments?per_page=100') { console.error('unexpected gh ' + a.join(' ')); process.exit(1); }\nprocess.stdout.write(fs.readFileSync(${JSON.stringify(data)}, 'utf8'));\n`);
  fs.chmodSync(path.join(binDir, 'gh'), 0o755);
  const env = { PATH: `${binDir}${path.delimiter}${process.env.PATH}` };
  const r = cli(root, ['pr-threads', runId, KEY], env);
  assert.equal(r.code, EXIT_UNANSWERED, r.stderr);
  assert.deepEqual([r.json.pr, r.json.answered, r.json.unanswered.map((u) => u.id)], [KEY, 2, [302, 305]]);
  assert.ok(fs.existsSync(threadsFile(runDir, KEY)));
  fs.writeFileSync(data, jsonl(COMMENTS.filter((c) => c.id !== 302 && c.id !== 305)));
  const ok = cli(root, ['pr-threads', runId, KEY], env);
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(ok.json.unanswered, []);
  for (const bad of [[runId], [runId, 'api#7'], [runId, KEY, 'extra']]) {
    const u = cli(root, ['pr-threads', ...bad], env);
    assert.equal(u.code, 64, bad.join(' '));
    assert.match(u.stderr, /usage: pr-threads <runId> <owner\/repo#n>/);
  }
  assert.match(cli(root, ['help']).stdout, /pr-threads <runId> <owner\/repo#n>/);
});
