import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cli, tmpProject, write, FIX } from './helpers.mjs';
import { readJsonIfExists, writeJson } from '../lib/fsutil.mjs';
import { proofConfig, commentMarker } from '../lib/proof.mjs';
import {
  publishProof, checkProof, checkRun, installExtension, recordProof, ProofError, EXIT_PROOF_ROUTE,
} from '../lib/proof-publish.mjs';

const HEAD = 'a'.repeat(40);
const KEY = 'o/api#7';
const FAKE_TOKEN = `ghp_${'a1B2'.repeat(10)}`;

const REPORT = (extra = '') => `# Verification report

Head SHA: {{HEAD_SHA}}
Change type: ui
Data: mock

## Commands run

- \`npx playwright test\`: the changed screens

## Results

Passed: 5
Failed: 0

## Screenshots

![Orders, empty state](./orders-empty.png)

## Before and after

### Orders, empty

Before: did not exist
![After: orders, empty state](./orders-empty.png)
${extra}`;

/** A run dir, a report dir with a screenshot and a fake gh that keeps the PR, its artifacts and its comments. */
function setup(t, world = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-proofpub-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runDir = path.join(dir, 'run');
  const proofDir = path.join(runDir, 'artifacts', 'proof-in');
  fs.mkdirSync(proofDir, { recursive: true });
  const report = path.join(proofDir, 'report.md');
  fs.writeFileSync(report, REPORT());
  const shot = path.join(proofDir, 'orders-empty.png');
  fs.writeFileSync(shot, 'png');
  const w = {
    pr: { headRefOid: HEAD, baseRefName: 'main', state: 'OPEN', url: 'https://github.com/o/api/pull/7' },
    list: [], comments: [], installed: true, calls: [], bodies: [], ...world,
  };
  const gh = (args) => {
    w.calls.push(args);
    const [a, b] = args;
    if (a === 'pr' && b === 'view') {
      const fields = args[args.indexOf('--json') + 1];
      if (fields === 'comments') return JSON.stringify({ comments: w.comments });
      return JSON.stringify(fields === 'headRefOid' ? { headRefOid: w.pr.headRefOid } : w.pr);
    }
    if (a === 'extension') {
      if (w.installFail) throw Object.assign(new Error('x'), { stderr: w.installFail });
      w.installed = true;
      return '';
    }
    if (a === 'pr' && b === 'comment') {
      w.bodies.push(fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8'));
      return '';
    }
    if (a === 'label' && b === 'list') return w.labelExists ? `${args[args.indexOf('--search') + 1]}\n` : '';
    if (a === 'label' && b === 'create') {
      w.labelExists = true;
      return '';
    }
    if (a === 'pr' && b === 'edit') {
      const l = args[args.indexOf('--remove-label') + 1];
      w.pr.labels = (w.pr.labels || []).filter((x) => x.name !== l);
      return '';
    }
    if (a === 'api' && args.includes('--paginate')) return (w.sticky || []).map((c) => `${c.id}\n`).join('');
    if (a === 'api' && args[1] === '-X' && args[2] === 'PATCH') {
      const id = Number(args[3].split('/').at(-1));
      w.sticky.find((c) => c.id === id).body = args[args.indexOf('-f') + 1].slice('body='.length);
      return '{}';
    }
    if (a === 'api' && args.includes('-f')) {
      w.sticky = [...(w.sticky || []), { id: 500 + (w.sticky || []).length, body: args[args.indexOf('-f') + 1].slice('body='.length) }];
      return '{}';
    }
    if (a === 'pr-artifact' && !w.installed) throw Object.assign(new Error('x'), { stderr: 'unknown command "pr-artifact" for "gh"' });
    if (a === 'pr-artifact' && b === 'publish') {
      if (w.publishFail) throw Object.assign(new Error('x'), { stderr: w.publishFail, stdout: 'failed\t\tverification-report\t\tquota' });
      w.bodies.push(fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8'));
      w.list = [{ number: 9, name: args[args.indexOf('--name') + 1], commitOid: args[args.indexOf('--commit') + 1], updatedAt: '2026-12-31T10:00:00Z' }];
      return w.publishOut ?? 'created\t9\tverification-report\treport.md\t\n';
    }
    if (a === 'pr-artifact' && b === 'list') {
      if (w.listFail) throw Object.assign(new Error('x'), { stderr: w.listFail });
      return JSON.stringify(w.list);
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const git = (args) => {
    if (args.includes('rev-parse')) return `${w.localHead ?? HEAD}\n`;
    if (args.includes('diff')) return w.changed ?? 'src/pages/Orders.tsx\n';
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  const base = { runDir, key: KEY, reportFile: report, attach: [shot], types: ['ui'], cfg: proofConfig({}), gh, git, now: () => Date.parse('2026-12-31T10:00:00Z'), cwd: dir };
  return { dir, runDir, report, shot, w, gh, git, base };
}

test('publish: validates, scrubs, publishes for the head, verifies and records', async (t) => {
  const s = setup(t);
  fs.writeFileSync(s.report, REPORT('\nTester ana@corp-mail.io, header Authorization: Bearer tok.en.value\n'));
  writeJson(path.join(s.runDir, 'artifacts', 'pr-tracker.json'), { prs: { [KEY]: { url: 'u', state: 'open' } } });
  const r = await publishProof({ ...s.base, repoDir: '/wt' });
  assert.deepEqual([r.mode, r.status, r.degraded, r.artifactNumber, r.passed, r.failed, r.attachments], ['artifact', 'created', false, 9, 5, 0, 1]);
  assert.deepEqual(r.scrubbed, { authorization: 1, email: 1 });
  const publish = s.w.calls.find((c) => c[1] === 'publish');
  assert.deepEqual(publish.slice(0, 4), ['pr-artifact', 'publish', 'https://github.com/o/api/pull/7', '--name']);
  assert.deepEqual(publish.slice(4, 5), ['verification-report']);
  assert.ok(publish.includes('--commit') && publish[publish.indexOf('--commit') + 1] === HEAD);
  assert.ok(publish[publish.indexOf('--attach') + 1].endsWith('orders-empty.png'));
  const body = s.w.bodies[0];
  assert.match(body, new RegExp(`Head SHA: ${HEAD}`));
  assert.ok(!body.includes('ana@corp-mail.io') && !body.includes('tok.en.value'));
  assert.deepEqual(fs.readdirSync(path.dirname(s.report)).filter((f) => f.includes('scrubbed')), [], 'the scrubbed copy is removed');
  const rec = readJsonIfExists(path.join(s.runDir, 'artifacts', 'proof-records.json')).prs[KEY];
  assert.deepEqual([rec.headSha, rec.mode, rec.artifactNumber, rec.types], [HEAD, 'artifact', 9, ['ui']]);
  const tracked = readJsonIfExists(path.join(s.runDir, 'artifacts', 'pr-tracker.json')).prs[KEY];
  assert.deepEqual(tracked.proof, { name: 'verification-report', headSha: HEAD, mode: 'artifact', publishedAt: '2026-12-31T10:00:00.000Z' });
  assert.ok(!JSON.stringify(s.w.calls).includes('--force'));
});

test('publish: without a tracker entry the record is still written; a flat tracker is updated in place', async (t) => {
  const s = setup(t);
  const r = await publishProof(s.base);
  assert.match(r.warnings[0], /changed files not checked/);
  assert.ok(readJsonIfExists(path.join(s.runDir, 'artifacts', 'proof-records.json')).prs[KEY]);
  assert.equal(readJsonIfExists(path.join(s.runDir, 'artifacts', 'pr-tracker.json')), null);
  const flat = path.join(s.runDir, 'artifacts', 'pr-tracker.json');
  writeJson(flat, { [KEY]: { state: 'open' } });
  recordProof(s.runDir, { key: KEY }, { name: 'verification-report', headSha: HEAD, mode: 'artifact', types: ['ui'], publishedAt: '2026-12-31T10:00:00.000Z' });
  assert.equal(readJsonIfExists(flat)[KEY].proof.headSha, HEAD);
});

test('publish: refuses with every reason listed and publishes nothing', async (t) => {
  const s = setup(t);
  fs.writeFileSync(s.report, `${REPORT()}\nleaked ${FAKE_TOKEN}\n`);
  await assert.rejects(publishProof({ ...s.base, attach: [] }), (e) => {
    assert.ok(e instanceof ProofError);
    assert.ok(e.errors.some((x) => /referenced but not attached/.test(x)));
    assert.ok(e.errors.some((x) => /secret-looking values \(github-token\)/.test(x)));
    return true;
  });
  assert.ok(!s.w.calls.some((c) => c[1] === 'publish'));
  assert.equal(readJsonIfExists(path.join(s.runDir, 'artifacts', 'proof-records.json')), null);
});

test('publish: the checkout must be at the PR head and the declared type must cover the diff', async (t) => {
  const s = setup(t, { localHead: 'b'.repeat(40), changed: 'src/pages/Orders.tsx\nsrc/orders.ts\n' });
  await assert.rejects(publishProof({ ...s.base, repoDir: '/wt' }), (e) => {
    assert.ok(e.errors.some((x) => /checkout is at bbbbbbb but the PR head is aaaaaaa/.test(x)));
    assert.ok(e.errors.some((x) => /need api proof but --type is ui/.test(x)));
    return true;
  });
});

test('publish: a script-only diff publishes with --type script and no request lines; --type ci is refused', async (t) => {
  const s = setup(t, { changed: 'scripts/db/db-indexes.ts\nscripts/db/db-indexes.test.ts\n' });
  fs.writeFileSync(s.report, `# Verification report

Head SHA: {{HEAD_SHA}}
Change type: script
Data: test

## Commands run

- \`npx jest scripts/db\`: the index script

## Results

Passed: 4
Failed: 0

## Run transcript

\`\`\`
$ npx jest scripts/db
Tests: 4 passed, 4 total
\`\`\`

## Before and after

### \`node scripts/db/db-indexes.ts --dry-run\`

Before: command did not exist

After:

\`\`\`
would create 2 indexes
\`\`\`
`);
  const r = await publishProof({ ...s.base, attach: [], types: ['script'], repoDir: '/wt' });
  assert.deepEqual([r.mode, r.passed, r.types], ['artifact', 4, ['script']]);
  await assert.rejects(publishProof({ ...s.base, attach: [], types: ['ci'], repoDir: '/wt' }), (e) => e.errors.some((x) => /need script proof but --type is ci/.test(x)));
});

test('publish: a closed PR, a bad type and a bad key are refused', async (t) => {
  const s = setup(t, { pr: { headRefOid: HEAD, baseRefName: 'main', state: 'MERGED', url: 'u' } });
  await assert.rejects(publishProof(s.base), /is MERGED/);
  await assert.rejects(publishProof({ ...s.base, types: ['ux'] }), /--type takes/);
  await assert.rejects(publishProof({ ...s.base, types: [] }), /--type takes/);
  await assert.rejects(publishProof({ ...s.base, key: 'nope' }), /not a PR key/);
});

test('publish: a missing extension is installed once and the publish retried', async (t) => {
  const s = setup(t, { installed: false });
  const r = await publishProof(s.base);
  assert.equal(r.mode, 'artifact');
  assert.deepEqual(s.w.calls.filter((c) => c[0] === 'extension'), [['extension', 'install', 'github/gh-pr-artifact']]);
  const noInstall = setup(t, { installed: false, installFail: 'boom' });
  const held = await publishProof({ ...noInstall.base, install: false, cfg: proofConfig({ whenUnavailable: 'block' }) });
  assert.match(held.reason, /extension-missing/);
  assert.ok(!noInstall.w.calls.some((c) => c[0] === 'extension'), 'install:false never installs');
  const failing = setup(t, { installed: false, installFail: 'network down' });
  await assert.rejects(publishProof(failing.base), /could not install github\/gh-pr-artifact: network down\. Run: gh extension install github\/gh-pr-artifact/);
  assert.deepEqual(await installExtension({ gh: () => { throw Object.assign(new Error('x'), { stderr: 'extension already installed' }); } }), { installed: false, already: true });
  assert.deepEqual(await installExtension({ gh: () => '' }), { installed: true });
});

test('publish: another gh failure is an error with the extension output', async (t) => {
  const s = setup(t, { publishFail: 'HTTP 500: server error' });
  await assert.rejects(publishProof(s.base), /gh pr-artifact publish failed: HTTP 500: server error\nfailed\t\tverification-report/);
});

test('publish: an unexpected result or a list without the head is an error', async (t) => {
  const odd = setup(t, { publishOut: 'weird\n' });
  await assert.rejects(publishProof(odd.base), /unexpected result/);
  const lost = setup(t);
  const gh = (args) => (args[1] === 'list' ? '[]' : lost.gh(args));
  await assert.rejects(publishProof({ ...lost.base, gh }), /does not show verification-report for aaaaaaa \(missing\)/);
});

test('publish with the preview off: comment posts a marked comment and keeps the attachments', async (t) => {
  const s = setup(t, { publishFail: 'HTTP 404: Not Found' });
  const r = await publishProof(s.base);
  assert.deepEqual([r.mode, r.status, r.degraded], ['comment', 'commented', true]);
  assert.match(r.warnings.at(-1), /the report is a PR comment and the attachments stayed in/);
  const body = s.w.bodies.at(-1);
  assert.ok(body.startsWith(commentMarker(HEAD)));
  assert.match(body, /\*\[screenshot: Orders, empty state \(orders-empty\.png\)\]\*/);
  assert.ok(!body.includes('!['));
  assert.ok(fs.existsSync(path.join(s.runDir, 'artifacts', 'proof', 'o__api__7', 'aaaaaaa', 'orders-empty.png')));
  const rec = readJsonIfExists(path.join(s.runDir, 'artifacts', 'proof-records.json')).prs[KEY];
  assert.deepEqual([rec.mode, rec.degraded.split(':')[0]], ['comment', 'preview-off']);
  assert.deepEqual(fs.readdirSync(path.dirname(s.report)).filter((f) => f.endsWith('.comment.md')), []);
  const big = setup(t, { publishFail: 'HTTP 404: Not Found' });
  fs.writeFileSync(big.report, REPORT(`\n${'x'.repeat(61000)}\n`));
  await assert.rejects(publishProof(big.base), /over the 60000 a PR comment takes/);
});

test('publish with the preview off: block stops and skip records nothing', async (t) => {
  const s = setup(t, { publishFail: 'HTTP 403: forbidden' });
  const blocked = await publishProof({ ...s.base, cfg: proofConfig({ whenUnavailable: 'block' }) });
  assert.deepEqual([blocked.blocked, blocked.mode], [true, null]);
  assert.match(blocked.next, /enables the Pull Request Artifacts feature preview/);
  const skipped = await publishProof({ ...s.base, cfg: proofConfig({ whenUnavailable: 'skip' }) });
  assert.equal(skipped.skipped, true);
  assert.equal(readJsonIfExists(path.join(s.runDir, 'artifacts', 'proof-records.json')), null);
  assert.ok(!s.w.calls.some((c) => c[1] === 'comment'));
});

test('check: present, stale, missing, unavailable with and without a comment, off', async (t) => {
  const s = setup(t);
  const chk = (o = {}) => checkProof({ key: KEY, gh: s.gh, cfg: proofConfig({}), ...o });
  assert.equal((await chk()).state, 'route');
  assert.equal((await chk()).rule, 'proof-missing');
  s.w.list = [{ number: 2, name: 'verification-report', commitOid: 'b'.repeat(40), updatedAt: '2026-12-30T10:00:00Z' }];
  assert.equal((await chk()).rule, 'proof-stale');
  s.w.list = [{ number: 2, name: 'verification-report', commitOid: HEAD, updatedAt: '2026-12-31T10:00:00Z' }];
  const ok = await chk();
  assert.deepEqual([ok.state, ok.status, ok.head], ['ok', 'present', HEAD]);
  assert.equal((await chk({ head: 'c'.repeat(40) })).status, 'stale');
  s.w.listFail = 'HTTP 404: Not Found';
  const unavailable = await chk();
  assert.deepEqual([unavailable.state, unavailable.rule, unavailable.kind], ['route', 'proof-comment', 'preview-off']);
  s.w.comments = [{ body: `${commentMarker(HEAD)}\nreport` }];
  assert.equal((await chk()).state, 'ok');
  assert.equal((await chk({ cfg: proofConfig({ required: false }) })).status, 'off');
  s.w.listFail = 'i/o timeout';
  assert.equal((await chk()).state, 'wait');
});

test('check without a key covers the open tracked PRs only', async (t) => {
  const s = setup(t);
  writeJson(path.join(s.runDir, 'artifacts', 'pr-tracker.json'), { prs: { [KEY]: { state: 'open' }, 'o/api#8': { state: 'merged', reported: true }, 'o/api#9': { state: 'closed' } } });
  s.w.list = [{ number: 2, name: 'verification-report', commitOid: HEAD, updatedAt: '2026-12-31T10:00:00Z' }];
  const r = await checkRun({ runDir: s.runDir, cfg: proofConfig({}), gh: s.gh });
  assert.deepEqual(r.map((x) => [x.pr, x.state]), [[KEY, 'ok']]);
  assert.deepEqual(await checkRun({ runDir: path.join(s.dir, 'none'), cfg: proofConfig({}), gh: s.gh }), []);
});

/** A CLI run with a fake `gh` first on PATH: it answers the calls above from files, and logs every call. */
function cliWorld(t, { list = [], pr = { headRefOid: HEAD, baseRefName: 'main', state: 'OPEN', url: 'https://github.com/o/api/pull/7' } } = {}) {
  const root = tmpProject(t);
  const init = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(init.code, 0, init.stderr);
  const { runId, runDir: dir } = init.json;
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'gh.log');
  write(path.join(root, 'list.json'), JSON.stringify(list));
  write(path.join(bin, 'gh'), `#!/bin/sh
echo "$@" >> '${log}'
case "$1 $2" in
  "pr view") echo '${JSON.stringify(pr)}' ;;
  "pr-artifact list") cat '${path.join(root, 'list.json')}' ;;
  "pr-artifact publish") echo '[{"number":9,"name":"verification-report","commitOid":"${HEAD}","updatedAt":"2026-12-31T10:00:00Z"}]' > '${path.join(root, 'list.json')}'; printf 'created\t9\tverification-report\treport.md\t\n' ;;
  *) echo "unexpected $@" >&2; exit 9 ;;
esac
`);
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  return { root, runId, dir, env, log };
}

test('CLI: proof template prints the skeleton and usage errors exit 64', (t) => {
  const root = tmpProject(t);
  const r = cli(root, ['proof', 'template', '--type', 'ui,api']);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /## Screenshots[\s\S]*## Flow proof/);
  assert.match(cli(root, ['proof', 'template', '--type', 'script']).stdout, /Change type: script[\s\S]*## Run transcript/);
  for (const bad of [['template'], ['template', '--type', 'ux'], ['nope'], []]) assert.equal(cli(root, ['proof', ...bad]).code, 64, bad.join(' '));
});

test('CLI: proof check reads the artifact list and exits 4 when the head has none, 0 when it has', (t) => {
  const w = cliWorld(t);
  const route = cli(w.root, ['proof', 'check', w.runId, KEY], w.env);
  assert.deepEqual([route.code, route.json.rule], [EXIT_PROOF_ROUTE, 'proof-missing'], 'proof.required is on by default');
  const eff = readJsonIfExists(path.join(w.dir, 'effective-config.json'));
  delete eff.config.proof;
  writeJson(path.join(w.dir, 'effective-config.json'), eff);
  const legacy = cli(w.root, ['proof', 'check', w.runId, KEY], w.env);
  assert.deepEqual([legacy.code, legacy.json.state], [0, 'off'], 'a run started before proof existed is not held back');
  const ok = cliWorld(t, { list: [{ number: 3, name: 'verification-report', commitOid: HEAD, updatedAt: '2026-12-31T10:00:00Z' }] });
  const present = cli(ok.root, ['proof', 'check', ok.runId, KEY, '--head', HEAD], ok.env);
  assert.deepEqual([present.code, present.json.state], [0, 'ok']);
  const all = cli(ok.root, ['proof', 'check', ok.runId], ok.env);
  assert.deepEqual([all.code, all.json.required, all.json.prs], [0, true, []]);
  for (const bad of [[w.runId, 'nope'], [w.runId, KEY, 'extra'], [w.runId, '--head', HEAD]]) assert.equal(cli(w.root, ['proof', 'check', ...bad], w.env).code, 64, bad.join(' '));
});

test('CLI: proof publish through the fake gh, and its usage errors', (t) => {
  const w = cliWorld(t);
  const report = path.join(w.dir, 'artifacts', 'proof-in', 'report.md');
  write(report, REPORT());
  write(path.join(w.dir, 'artifacts', 'proof-in', 'orders-empty.png'), 'png');
  const shot = path.join(w.dir, 'artifacts', 'proof-in', 'orders-empty.png');
  const r = cli(w.root, ['proof', 'publish', w.runId, KEY, '--report', report, '--type', 'ui', '--attach', shot], w.env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([r.json.mode, r.json.artifactNumber, r.json.headSha], ['artifact', 9, HEAD]);
  assert.equal(readJsonIfExists(path.join(w.dir, 'artifacts', 'proof-records.json')).prs[KEY].headSha, HEAD);
  assert.equal(cli(w.root, ['proof', 'check', w.runId, KEY], w.env).code, 0, 'the check now sees the report for the head');
  const bad = cli(w.root, ['proof', 'publish', w.runId, KEY, '--type', 'ui'], w.env);
  assert.equal(bad.code, 64);
  assert.equal(cli(w.root, ['proof', 'publish', w.runId, '--report', report, '--type', 'ui'], w.env).code, 64);
  assert.equal(cli(w.root, ['proof', 'publish', w.runId, KEY, '--report', report, '--type', 'zz'], w.env).code, 64);
  assert.match(fs.readFileSync(w.log, 'utf8'), /pr-artifact publish https:\/\/github.com\/o\/api\/pull\/7 --name verification-report/);
});

test('CLI: proof install runs the one allowed extension install', (t) => {
  const root = tmpProject(t);
  const bin = path.join(root, 'bin');
  const log = path.join(root, 'gh.log');
  write(path.join(bin, 'gh'), `#!/bin/sh\necho "$@" >> '${log}'\n`);
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  const r = cli(root, ['proof', 'install'], { PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  assert.deepEqual([r.code, r.json], [0, { installed: true }]);
  assert.equal(fs.readFileSync(log, 'utf8').trim(), 'extension install github/gh-pr-artifact');
});

// ---- the human sign-off (proof.humanApproval, human decision 2027-01-01)
test('publish with the sign-off required: creates the label, removes a stale one and posts then updates one sticky comment', async (t) => {
  const { base, w } = setup(t, { pr: { headRefOid: HEAD, baseRefName: 'main', state: 'OPEN', url: 'https://github.com/o/api/pull/7', labels: [{ name: 'brief2app' }, { name: 'proof-approved' }] } });
  const cfg = proofConfig({ humanApproval: { required: true } });
  const first = await publishProof({ ...base, cfg });
  assert.deepEqual(first.signOff, { label: 'proof-approved', removed: true, comment: 'created' });
  assert.deepEqual(w.pr.labels, [{ name: 'brief2app' }]);
  assert.ok(w.calls.some((c) => c.join(' ') === 'label create proof-approved --repo o/api --color 0e8a16 --description A human read the verification report of the head'));
  assert.ok(w.calls.some((c) => c.join(' ') === 'pr edit 7 --repo o/api --remove-label proof-approved'));
  assert.equal(w.sticky.length, 1);
  assert.match(w.sticky[0].body, /^<!-- brief2app-proof-approval -->\nProof updated for aaaaaaa: please review the verification report and add the `proof-approved` label/);
  w.pr.headRefOid = 'b'.repeat(40);
  const second = await publishProof({ ...base, git: () => { throw new Error('no repo'); }, cfg });
  assert.deepEqual(second.signOff, { label: 'proof-approved', removed: false, comment: 'updated' });
  assert.equal(w.sticky.length, 1, 'one sticky comment, updated in place');
  assert.match(w.sticky[0].body, /Proof updated for bbbbbbb/);
  assert.deepEqual(second.warnings, ['changed files not checked: pass --repo <worktree> so the declared type is compared with the diff']);
});

test('publish without the sign-off (the default) touches no label and posts no comment; comment: false skips the comment', async (t) => {
  const { base, w } = setup(t);
  const r = await publishProof(base);
  assert.equal(r.signOff, undefined);
  assert.ok(!w.calls.some((c) => c[0] === 'label' || (c[0] === 'pr' && c[1] === 'edit') || c[0] === 'api'));
  const quiet = await publishProof({ ...base, cfg: proofConfig({ humanApproval: { required: true, comment: false } }) });
  assert.deepEqual(quiet.signOff, { label: 'proof-approved', removed: false, comment: null });
  assert.equal(w.sticky, undefined);
});

test('publish: a sign-off step that fails is a warning, never an undone publish', async (t) => {
  const { base, w } = setup(t, { pr: { headRefOid: HEAD, baseRefName: 'main', state: 'OPEN', url: 'https://github.com/o/api/pull/7', labels: [{ name: 'proof-approved' }] } });
  const gh = (args) => {
    if (args[0] === 'label' || (args[0] === 'pr' && args[1] === 'edit') || args[0] === 'api') throw Object.assign(new Error('x'), { stderr: 'HTTP 403: Resource not accessible by integration' });
    return base.gh(args);
  };
  const r = await publishProof({ ...base, gh, cfg: proofConfig({ humanApproval: { required: true } }) });
  assert.equal(r.mode, 'artifact');
  assert.deepEqual(r.signOff, { label: 'proof-approved', removed: false, comment: null });
  assert.equal(r.warnings.filter((x) => /could not (create|remove|post)/.test(x)).length, 3);
  assert.equal(w.list.length, 1);
});

test('CLI: proof enable turns proof on for a run frozen before proof existed, through the CLI, and never off', (t) => {
  const w = cliWorld(t);
  const file = path.join(w.dir, 'effective-config.json');
  const eff = readJsonIfExists(file);
  delete eff.config.proof;
  writeJson(file, eff);
  const legacy = cli(w.root, ['proof', 'check', w.runId], w.env);
  assert.deepEqual([legacy.json.required, legacy.json.legacy], [false, true]);
  const on = cli(w.root, ['proof', 'enable', w.runId], w.env);
  assert.equal(on.code, 0, on.stderr);
  assert.deepEqual([on.json.changed, on.json.required, on.json.humanApproval], [true, true, false]);
  assert.match(on.json.provenance, /^proof enable .* \(the run began before proof existed\)$/);
  assert.deepEqual(readJsonIfExists(file).config.proof, { required: true });
  assert.equal(cli(w.root, ['proof', 'enable', w.runId], w.env).json.changed, false, 'a second call changes nothing');
  const signOff = cli(w.root, ['proof', 'enable', w.runId, '--human-approval'], w.env);
  assert.deepEqual([signOff.json.changed, signOff.json.humanApproval], [true, true]);
  assert.deepEqual(readJsonIfExists(file).config.proof, { required: true, humanApproval: { required: true } });
  assert.equal(cli(w.root, ['proof', 'enable'], w.env).code, 64);
});
