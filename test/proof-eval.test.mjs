// The eval proof type: a prompt or eval-suite change (the repo profile's evalPaths) is proven by repeated runs on the
// real gateway, before and after, not by one test that fails on the base.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJson } from '../lib/util/fsutil.mjs';
import { proofConfig } from '../lib/core/proof/proof.mjs';
import { publishProof } from '../lib/core/proof/proof-publish.mjs';
import { PROOF_TYPES, classifyFiles, missingTypes, reportTemplate, validateReport } from '../lib/core/proof/proof-report.mjs';
import { normalizeRole, repoInfo } from '../lib/core/project/repo-roles.mjs';

const HEAD = 'b'.repeat(40);
const CFG = proofConfig({});

const REPORT = (runs = '| answers stay in the asked language | 79/200 | 39.5% | 0/200 | 0% |', gateway = 'Gateway: real') => `# Verification report

Head SHA: {{HEAD_SHA}}
Change type: eval
Data: test

## Commands run

- \`npm run eval -- --runs 200\`: the eval suite, 200 runs per scenario on the real gateway, base and head

## Results

Passed: 200
Failed: 0

## Eval runs

${gateway}

| Scenario | Before (base): failed/runs | Before fail rate | After (head): failed/runs | After fail rate |
| --- | --- | --- | --- | --- |
${runs}
`;

test('eval is a proof type, and the template asks for the eval runs', () => {
  assert.ok(PROOF_TYPES.includes('eval'));
  const t = reportTemplate(['eval']);
  assert.match(t, /## Eval runs/);
  assert.match(t, /Gateway: real/);
  assert.doesNotMatch(t, /## Tests\n/);
});

test('files under the profile evalPaths need eval proof, and only an eval declaration covers them', () => {
  const info = { role: 'api', evalPaths: ['src/prompt/**', 'evals/**'] };
  assert.deepEqual(classifyFiles(['src/prompt/classify.md'], info), ['eval']);
  assert.deepEqual(classifyFiles(['src/prompt/classify.md', 'evals/a.yaml', 'src/services/a.ts'], info), ['api', 'eval']);
  assert.deepEqual(missingTypes(['api'], ['eval']), ['eval']);
  assert.deepEqual(missingTypes(['eval'], ['eval']), []);
  assert.deepEqual(missingTypes(['api', 'eval'], ['api', 'eval']), []);
  assert.deepEqual(classifyFiles(['src/prompt/classify.md'], { role: 'api', evalPaths: [] }), ['ci'], 'unmarked paths follow the path rules');
});

test('the report must show before and after runs per scenario on the real gateway', () => {
  const ok = validateReport(REPORT().replace('{{HEAD_SHA}}', HEAD), { types: ['eval'], head: HEAD, cfg: CFG, reportDir: '/r' });
  assert.deepEqual(ok.errors, []);
  const bad = (text) => validateReport(text.replace('{{HEAD_SHA}}', HEAD), { types: ['eval'], head: HEAD, cfg: CFG, reportDir: '/r' }).errors.join('\n');
  assert.match(bad(REPORT(undefined, 'Gateway: mock')), /Gateway: real/);
  assert.match(bad(REPORT('| s | 1 failure | x | 0 failures | y |')), /one table row per scenario/);
  assert.match(bad(REPORT('| s | 5/100 | 5% | 0/200 | 0% |')), /same number of runs/);
  assert.match(bad(REPORT('| s | 300/200 | x | 0/200 | 0% |')), /failed cannot exceed runs/);
  assert.match(bad(REPORT().replace('## Eval runs', '## Other')), /missing section "## Eval runs"/);
});

test('an eval-only report publishes with no captured test, and the diff must be covered by eval', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-proofeval-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runDir = path.join(dir, 'run');
  const profileDir = path.join(dir, 'profile');
  fs.mkdirSync(path.join(runDir, 'artifacts'), { recursive: true });
  writeJson(path.join(runDir, 'run-state.json'), { profileDir });
  writeJson(path.join(profileDir, 'system-map.json'), { repos: [{ name: 'api', role: 'API service', evalPaths: ['src/prompt/**'] }] });
  assert.deepEqual(repoInfo(runDir, 'api'), { role: 'api', evalPaths: ['src/prompt/**'] });
  assert.equal(repoInfo(runDir, 'web'), null);
  const report = path.join(runDir, 'artifacts', 'report.md');
  fs.writeFileSync(report, REPORT());
  const list = [];
  const gh = (args) => {
    const [a, b] = args;
    if (a === 'pr' && b === 'view') return JSON.stringify({ headRefOid: HEAD, baseRefName: 'main', state: 'OPEN', url: 'https://github.com/o/api/pull/7' });
    if (a === 'pr-artifact' && b === 'publish') {
      list.push({ number: 9, name: args[args.indexOf('--name') + 1], commitOid: args[args.indexOf('--commit') + 1], updatedAt: '2027-01-02T10:00:00Z' });
      return 'created\t9\tverification-report\treport.md\t\n';
    }
    if (a === 'pr-artifact' && b === 'list') return JSON.stringify(list);
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const changed = (files) => (args) => (args.includes('rev-parse') ? `${HEAD}\n` : files);
  const base = { runDir, key: 'o/api#7', reportFile: report, attach: [], types: ['eval'], cfg: CFG, gh, repoDir: '/wt', cwd: dir, now: () => Date.parse('2027-01-02T10:00:00Z') };
  const r = await publishProof({ ...base, git: changed('src/prompt/classify.md\n') });
  assert.deepEqual([r.mode, r.types], ['artifact', ['eval']]);
  const wrong = await publishProof({ ...base, types: ['api'], git: changed('src/prompt/classify.md\n') });
  assert.equal(wrong.status, 'uploaded_with_problems');
  assert.ok(wrong.problems.some((x) => /need eval proof but --type is api/.test(x)));
});

test('a role in the profile is mapped to the enum', () => {
  for (const [text, role] of [['api', 'api'], ['generated client', 'client'], ['web app', 'ui'], ['Front-end SPA', 'ui'], ['background worker', 'worker'], ['mixed', null], ['', null], ['Terraform modules', 'infra'], ['ui and api', null], ['??', 'other']]) {
    assert.equal(normalizeRole(text), role, text);
  }
});
