import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readJsonIfExists, sha256, sha256File } from '../lib/util/fsutil.mjs';
import { validate } from '../lib/util/validate.mjs';
import { applyCapture, captureProof, cellText, partProblems, renderBeforeAfter, runTest } from '../lib/core/proof/proof-capture.mjs';
import { validateReport } from '../lib/core/proof/proof-report.mjs';
import { proofConfig } from '../lib/core/proof/proof.mjs';

const KEY = 'o/api#7';
const CHECK = 'grep -q new value.txt && echo "PASS value is new" || { echo "FAIL value is $(cat value.txt)"; exit 1; }';

/** A git repo whose base commit has value.txt "old" and whose head commit has "new": the check fails on the base, passes on the head. */
function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-capture-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wt = path.join(dir, 'wt');
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(wt);
  fs.mkdirSync(runDir);
  const git = (...args) => execFileSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(wt, 'value.txt'), 'old\n');
  fs.writeFileSync(path.join(wt, 'check.sh'), `${CHECK}\n`);
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(wt, 'value.txt'), 'new\n');
  git('commit', '-q', '-am', 'head');
  return { dir, wt, runDir, git, base, head: git('rev-parse', 'HEAD') };
}

test('capture: the test fails on the base worktree and passes on the head; outputs, exits and new screenshots are recorded with hashes', async (t) => {
  const r = repo(t);
  // an older screenshot in the head worktree is not from this run and is never copied
  fs.mkdirSync(path.join(r.wt, 'shots'));
  fs.writeFileSync(path.join(r.wt, 'shots', 'old.png'), 'stale');
  fs.utimesSync(path.join(r.wt, 'shots', 'old.png'), new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  const part = await captureProof({
    runDir: r.runDir, key: KEY, test: 'sh check.sh; s=$?; mkdir -p shots && cp value.txt shots/screen.png; exit $s', worktree: r.wt, base: r.base, screenshots: 'shots', title: 'value shows new',
    setup: 'UI base -> head with VITE_DATA_SOURCE=api; o/api at 4d5e6f7 from main, local MongoDB on 4017, seeded through the API', fault: 'GET /value answers 500',
  });
  assert.deepEqual([part.id, part.title, part.base.sha, part.head.sha, part.base.exit, part.head.exit, part.deps], [1, 'value shows new', r.base, r.head, 1, 0, 'none']);
  assert.equal(part.base.output, 'FAIL value is old');
  assert.equal(part.head.output, 'PASS value is new');
  assert.equal(part.base.outputSha256, sha256('FAIL value is old'));
  const dir = path.join(r.runDir, 'artifacts', 'proof', 'o__api__7');
  assert.deepEqual(part.base.images.map((i) => i.file), ['capture/1-before-1.png']);
  assert.deepEqual(part.head.images.map((i) => i.file), ['capture/1-after-1.png']);
  assert.equal(fs.readFileSync(path.join(dir, 'capture', '1-before-1.png'), 'utf8'), 'old\n');
  assert.equal(part.head.images[0].sha256, sha256File(path.join(dir, 'capture', '1-after-1.png')));
  const record = readJsonIfExists(path.join(dir, 'capture.json'));
  assert.deepEqual(validate('proof-capture.schema.json', record).errors, []);
  assert.deepEqual(partProblems(part), []);
  assert.equal(r.git('worktree', 'list').split('\n').length, 1, 'the temporary base worktree is removed');
  const second = await captureProof({ runDir: r.runDir, key: KEY, test: 'sh check.sh', worktree: r.wt, base: r.base });
  assert.deepEqual([second.id, second.title, second.head.images], [2, 'sh check.sh', []]);
  const md = renderBeforeAfter([part], { dir, reportDir: path.join(r.runDir, 'artifacts', 'proof', 'task-1') });
  // side by side: the header, the screenshots in one row, the results with the output in the next
  assert.deepEqual([part.setup, part.fault], ['UI base -> head with VITE_DATA_SOURCE=api; o/api at 4d5e6f7 from main, local MongoDB on 4017, seeded through the API', 'GET /value answers 500']);
  assert.match(md, /^## Before and after\n\nSetup: UI base -> head with VITE_DATA_SOURCE=api; o\/api at 4d5e6f7/);
  assert.match(md, /fault injected in the browser: GET \/value answers 500 \(produced by the evidence test, not the backend's behaviour\)/);
  assert.match(md, /### value shows new\n\nTest: `sh check\.sh; .*` at [0-9a-f]{7} \(base [0-9a-f]{7}\)\n\nfault injected in the browser: [^\n]*\n\n\| Before \([0-9a-f]{40} [0-9a-f]{7}\) \| After \(head [0-9a-f]{7}\) \|\n\| --- \| --- \|\n\| !\[Before: value shows new \(1\)\]\(\.\.\/o__api__7\/capture\/1-before-1\.png\) \| !\[After: value shows new \(1\)\]\(\.\.\/o__api__7\/capture\/1-after-1\.png\) \|\n\| exit 1, \d+\.\d s<br><pre>FAIL value is old<\/pre> \| exit 0, \d+\.\d s<br><pre>PASS value is new<\/pre> \|/);
  assert.deepEqual(validateReport(`# Verification report\n\nHead SHA: ${r.head}\nChange type: ui\nData: test\n\n## Commands run\n\n- \`sh check.sh\`: value\n\n## Results\n\nPassed: 1\nFailed: 0\n\n## Differences from the mocks\n\n- none found\n\n${md}`, { types: ['ui'], head: r.head, cfg: proofConfig({}), reportDir: path.join(r.runDir, 'artifacts', 'proof', 'task-1'), attachments: [...part.base.images, ...part.head.images].map((i) => path.join(dir, i.file)) }).errors, [], 'the rendered table passes validateReport');
});

test('capture: a dirty head worktree, a missing test and a lone --into are refused', async (t) => {
  const r = repo(t);
  fs.writeFileSync(path.join(r.wt, 'value.txt'), 'edited\n');
  await assert.rejects(captureProof({ runDir: r.runDir, key: KEY, test: CHECK, worktree: r.wt, base: r.base }), /uncommitted changes/);
  await assert.rejects(captureProof({ runDir: r.runDir, key: KEY, worktree: r.wt, base: r.base }), /--test/);
  await assert.rejects(captureProof({ runDir: r.runDir, key: KEY, test: CHECK, worktree: r.wt, base: r.base, into: 'x.sh' }), /go together/);
  await assert.rejects(captureProof({ runDir: r.runDir, key: 'nope', test: CHECK, worktree: r.wt, base: r.base }), /not a PR key/);
});

test('capture: an evidence-only test is copied into both worktrees for the run, removed after, and recorded with its source', async (t) => {
  const r = repo(t);
  const evidence = path.join(r.dir, 'evidence-tests', 'value.e2e.sh');
  fs.mkdirSync(path.dirname(evidence));
  fs.writeFileSync(evidence, 'grep -q new value.txt && echo "evidence: new" || { echo "evidence: not new"; exit 1; }\n');
  const part = await captureProof({ runDir: r.runDir, key: KEY, test: 'sh e2e/evidence/value.e2e.sh', worktree: r.wt, base: r.base, evidenceTest: evidence, into: 'e2e/evidence/value.e2e.sh' });
  assert.deepEqual([part.base.exit, part.head.exit, part.base.output, part.head.output], [1, 0, 'evidence: not new', 'evidence: new']);
  assert.equal(part.evidenceOnly, true);
  assert.deepEqual(part.evidenceTest, { path: 'e2e/evidence/value.e2e.sh', source: fs.readFileSync(evidence, 'utf8'), sha256: sha256(fs.readFileSync(evidence, 'utf8')) });
  assert.equal(fs.existsSync(path.join(r.wt, 'e2e')), false, 'the copy and the folders it made are removed from the head worktree');
  assert.equal(r.git('status', '--porcelain'), '', 'nothing to commit');
  const md = renderBeforeAfter([part], { dir: path.join(r.runDir, 'artifacts', 'proof', 'o__api__7'), reportDir: r.runDir });
  assert.match(md, /Evidence-only test \(not committed\): `e2e\/evidence\/value\.e2e\.sh`\n\n<details><summary>Test source<\/summary>\n\n```\ngrep -q new value\.txt/);
  await assert.rejects(captureProof({ runDir: r.runDir, key: KEY, test: 'sh check.sh', worktree: r.wt, base: r.base, evidenceTest: evidence, into: 'check.sh' }), /is tracked in the repo/);
  await assert.rejects(captureProof({ runDir: r.runDir, key: KEY, test: 'sh check.sh', worktree: r.wt, base: r.base, evidenceTest: evidence, into: '../outside.sh' }), /inside the repo/);
  assert.equal(r.git('worktree', 'list').split('\n').length, 1);
});

test('partProblems: the test must pass on the head and fail on the base, unless the part is no behaviour change', () => {
  const side = (exit) => ({ exit, timedOut: false, output: 'x', images: [] });
  const part = (b, h, noBehaviourChange = false) => ({ id: 1, title: 't', noBehaviourChange, base: side(b), head: side(h) });
  assert.deepEqual(partProblems(part(1, 0)), []);
  assert.match(partProblems(part(0, 0))[0], /passes on the base too/);
  assert.deepEqual(partProblems(part(0, 0, true)), []);
  assert.match(partProblems(part(1, 0, true))[0], /marked no behaviour change, but the test fails on the base/);
  assert.match(partProblems(part(1, 1))[0], /does not pass on the head/);
  assert.equal(runTest('echo a; echo b >&2; exit 3', { cwd: os.tmpdir(), lines: 1 }).output, 'b');
  assert.equal(runTest('exit 3', { cwd: os.tmpdir() }).exit, 3);
  assert.equal(runTest('sleep 5', { cwd: os.tmpdir(), timeoutSec: 0.2 }).timedOut, true);
});

test('render: backend parts show the two outputs side by side in one row, escaped so the table holds', () => {
  const side = (sha, exit, output) => ({ sha, exit, timedOut: false, durationMs: 2100, output, outputSha256: sha256(output), images: [] });
  const part = { id: 1, title: 'keeps the note', test: 'npx jest orders', noBehaviourChange: false, base: { ref: 'origin/main', ...side('c'.repeat(40), 1, 'FAIL a | b\n<x> & y') }, head: side('a'.repeat(40), 0, 'PASS') };
  const md = renderBeforeAfter([part], { dir: '/d', reportDir: '/d' });
  assert.match(md, /\| Before \(main ccccccc\) \| After \(head aaaaaaa\) \|\n\| --- \| --- \|\n\| <pre>FAIL a &#124; b<br>&lt;x&gt; &amp; y<\/pre> \| <pre>PASS<\/pre> \|\n\| exit 1, 2\.1 s \| exit 0, 2\.1 s \|/);
  assert.equal(cellText('a|b\nc'), 'a&#124;b<br>c');
  const report = `# Verification report\n\nHead SHA: ${'a'.repeat(40)}\nChange type: api\nData: test\n\n## Commands run\n\n- \`npx jest orders\`: orders\n\n## Results\n\nPassed: 1\nFailed: 0\n\n## Tests\n\n- orders: passed\n\n${md}`;
  const ok = validateReport(report, { types: ['api'], head: 'a'.repeat(40), cfg: proofConfig({}), reportDir: '/d', attachments: [] });
  assert.deepEqual(ok.errors, []);
  const empty = validateReport(report.replace('<pre>PASS</pre>', '<pre></pre>'), { types: ['api'], head: 'a'.repeat(40), cfg: proofConfig({}), reportDir: '/d', attachments: [] });
  assert.ok(empty.errors.some((e) => /needs the test output on the base and on the head/.test(e)));
});

test('no demo mode: a ui capture whose page text or output shows a demo marker is refused; page text is captured next to each screenshot', async (t) => {
  const r = repo(t);
  const cmd = 'sh check.sh; s=$?; mkdir -p shots && cp value.txt shots/orders.png && echo "Orders. Demo data: this page shows sample data" > shots/orders.txt; exit $s';
  const part = await captureProof({ runDir: r.runDir, key: KEY, test: cmd, worktree: r.wt, base: r.base, screenshots: 'shots', title: 'orders' });
  assert.deepEqual(part.head.pages.map((pg) => [pg.file, pg.text.trim()]), [['capture/1-after-1.txt', 'Orders. Demo data: this page shows sample data']]);
  const { demoMarkers } = proofConfig({});
  const problems = partProblems(part, { demoMarkers });
  assert.ok(problems.some((e) => /the head run shows the demo marker "Demo data": ui evidence comes from the app running on its real data source/.test(e)));
  assert.ok(problems.some((e) => /the base run shows the demo marker/.test(e)));
  assert.deepEqual(partProblems(part, { demoMarkers: proofConfig({ demoMarkers: [] }).demoMarkers }), [], 'an org can turn the check off');
  const inOutput = { ...part, head: { ...part.head, pages: [], output: 'PASS, banner: DEMO MODE on' } };
  assert.ok(partProblems(inOutput, { demoMarkers }).some((e) => /demo marker "Demo mode"/.test(e)), 'the test output counts too, case-insensitive');
  const backend = { ...part, base: { ...part.base, images: [] }, head: { ...part.head, images: [] } };
  assert.deepEqual(partProblems(backend, { demoMarkers }), [], 'only ui captures (with screenshots) are checked');
  assert.deepEqual(validate('proof-capture.schema.json', readJsonIfExists(path.join(r.runDir, 'artifacts', 'proof', 'o__api__7', 'capture.json'))).errors, []);
});

test('capture: a later capture with the same title on the same head supersedes the earlier one in publish; other titles stay', async (t) => {
  const r = repo(t);
  const cap = (title, extra = {}) => captureProof({ runDir: r.runDir, key: KEY, test: 'sh check.sh', worktree: r.wt, base: r.base, title, ...extra });
  await cap('value', { base: r.head });
  await cap('other');
  await cap('value');
  const file = path.join(r.runDir, 'artifacts', 'proof', 'o__api__7', 'capture.json');
  const record = readJsonIfExists(file);
  assert.deepEqual(record.parts.map((x) => [x.id, x.title, x.supersededBy ?? null]), [[1, 'value', 3], [2, 'other', null], [3, 'value', null]]);
  assert.deepEqual(validate('proof-capture.schema.json', record).errors, []);
  const { text, errors } = applyCapture({ text: '## Before and after\n', head: r.head, runDir: r.runDir, p: { key: KEY, owner: 'o', name: 'api', number: 7 }, reportDir: path.dirname(file) });
  assert.deepEqual(errors, []);
  assert.deepEqual(text.match(/^### .*$/gm), ['### other', '### value']);
});
