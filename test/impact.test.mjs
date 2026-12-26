// Change impact for existing projects: report checks, PR diff vs prediction, regression checks, plan coverage, human PRs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFix } from './helpers.mjs';
import { globToRegExp, matchPath, specificity } from '../lib/glob.mjs';
import * as impact from '../lib/impact.mjs';

const report = () => readFix('impact-report.json');
const systemMap = () => readFix('system-map.json');
const REPOS = ['api', 'web', 'api-client'];

test('glob: ** crosses folders, * and ? stay in one segment, plain paths cover folders', () => {
  assert.ok(globToRegExp('src/**/*.ts').test('src/a/b/c.ts'));
  assert.ok(globToRegExp('src/**/*.ts').test('src/c.ts'));
  assert.ok(!globToRegExp('src/*.ts').test('src/a/c.ts'));
  assert.ok(globToRegExp('a?.md').test('ab.md'));
  assert.ok(globToRegExp('src/**').test('src/x/y'));
  assert.ok(globToRegExp('file.(x)').test('file.(x)'));
  assert.equal(globToRegExp('src/**'), globToRegExp('src/**')); // cached
  assert.ok(matchPath('src/lib', 'src/lib/money.ts'));
  assert.ok(matchPath('./src/lib/', 'src/lib/money.ts'));
  assert.ok(matchPath('src/lib/money.ts', 'src/lib/money.ts'));
  assert.ok(!matchPath('src/lib', 'src/library.ts'));
  assert.ok(matchPath('**', 'anything/at/all'));
  assert.ok(matchPath('', 'x'));
  assert.ok(matchPath('src/**/*.test.ts', 'src\\a\\b.test.ts'));
  assert.ok(specificity('src/legacy/**') > specificity('src/**'));
  assert.ok(specificity('src/legacy/a.ts') > specificity('src/legacy/**'));
});

test('developerRole: kebab-case agent name from any repo folder name', () => {
  assert.equal(impact.developerRole('api'), 'api-developer');
  assert.equal(impact.developerRole('Shop_API.v2'), 'shop-api-v2-developer');
  assert.equal(impact.unitRepo('api:src/a.ts#f'), 'api');
  assert.equal(impact.unitPath('api:src/a.ts#f'), 'src/a.ts');
});

test('checkReport: the fixture is consistent with the system map and the profile repos', () => {
  assert.deepEqual(impact.checkReport(report(), { systemMap: systemMap(), repos: REPOS }), []);
});

test('checkReport: unknown repos, flows, units, dependents and duplicate ids are errors', () => {
  const r = report();
  r.repos.push({ name: 'billing', reason: 'x' }, { name: 'api-client', reason: 'x', new: true });
  r.touched.push({ unit: 'ghost:src/x.ts', why: 'x' });
  r.dependents.push({ unit: 'api:src/a.ts', of: 'api:src/not-touched.ts', via: 'code', level: 'direct' });
  r.flowsAtRisk.push({ ...r.flowsAtRisk[0] }, { id: 'FLOW-099', name: 'Nope', why: 'x', risk: 'low' });
  r.gaps.push({ ...r.gaps[0] }, { id: 'TGAP-002', target: 'x', repo: 'mobile', description: 'x' });
  r.predictedFiles.push('other:README.md');
  const errs = impact.checkReport(r, { systemMap: systemMap(), repos: REPOS }).join('\n');
  for (const re of [/billing is not in the project profile/, /api-client is marked new but is already/, /ghost:src\/x.ts names repo ghost/, /ghost has touched units but is not listed/,
    /api:src\/not-touched.ts is not a touched unit/, /FLOW-001 is listed twice/, /FLOW-099 is not a flow of the system map/, /TGAP-001 is listed twice/, /TGAP-002 names repo mobile/, /other:README.md names repo other/]) {
    assert.match(errs, re);
  }
  // A repo the request creates is allowed, and without a system map flows are not checked.
  const ok = report();
  ok.repos.push({ name: 'mobile', reason: 'new app', new: true });
  ok.touched.push({ unit: 'mobile:src/app.ts', why: 'new' });
  ok.flowsAtRisk.push({ id: 'FLOW-050', name: 'x', why: 'x', risk: 'low' });
  assert.deepEqual(impact.checkReport(ok, { repos: REPOS }), []);
  assert.deepEqual(impact.checkReport(ok, {}).length > 0, true);
});

test('outsideImpact: touched units, mayChange dependents and predictedFiles are predicted; the rest is flagged', () => {
  const r = report();
  const p = impact.predictedPaths(r);
  assert.deepEqual(p.get('api'), ['src/lib/money.ts', 'CHANGELOG.md']);
  assert.deepEqual(p.get('web'), ['src/checkout/summary.tsx']);
  assert.deepEqual(impact.outsideImpact(r, 'api', ['src/lib/money.ts', 'CHANGELOG.md', 'src/payments/service.ts']), ['src/payments/service.ts']);
  assert.deepEqual(impact.outsideImpact(r, 'web', ['src/checkout/summary.tsx']), []);
  assert.deepEqual(impact.outsideImpact(r, 'api-client', ['src/x.ts']), ['src/x.ts']);
  r.touched.push({ unit: 'web:src/checkout/**', why: 'glob' });
  assert.deepEqual(impact.outsideImpact(r, 'web', ['src/checkout/a/b.tsx', 'src/home.tsx']), ['src/home.tsx']);
});

test('regressionErrors: every flow at risk needs a requirement with origin impact:<FLOW-ID>', () => {
  const r = report();
  const reqs = { requirements: [{ id: 'NFR-001', origin: 'impact:FLOW-001' }, { id: 'FR-001', origin: 'brief' }] };
  assert.deepEqual(impact.regressionErrors(r, reqs), ['flow at risk FLOW-002 (Order history) has no regression check: add a requirement with origin impact:FLOW-002']);
  reqs.requirements[0].origin = 'impact:FLOW-001, FLOW-002';
  assert.deepEqual(impact.regressionErrors(r, reqs), []);
  assert.equal(impact.regressionErrors(r, null).length, 2);
});

const plan = (tasks) => ({ phases: [{ id: 'P1', tasks }] });
const task = (id, title, ownerRole = 'developer', filesOwned = ['src/**']) => ({ id, title, ownerRole, filesOwned, dependsOn: [], estimateTokens: 1 });

test('planErrors: every repo of the report gets a task, every gap a regression-test task, a refactor every flow', () => {
  const r = report();
  const good = plan([task('T1', 'round half-even [TGAP-001] regression test', 'api-developer'), task('T2', 'web: summary rounding')]);
  assert.deepEqual(impact.planErrors(r, good), []);
  const errs = impact.planErrors(r, plan([task('T1', 'api: rounding [TGAP-0011]')]), { size: 'refactor' });
  assert.match(errs.join('\n'), /names repo web, but no plan task works in it \(owner web-developer or a title starting "web:"\)/);
  assert.match(errs.join('\n'), /test gap TGAP-001 .* has no regression-test task/);
  assert.match(errs.join('\n'), /refactor: flow at risk FLOW-001 \(Checkout\) needs a regression-test task first/);
  assert.equal(impact.taskRepo(task('T9', 'unknown: x'), ['api']), null);
});

test('humanPrOverlaps: a human PR changing files a task owns in the same repo', () => {
  const p = plan([task('T1', 'api: rounding', 'api-developer', ['src/lib/**']), task('T2', 'docs only', 'developer', ['docs/**']), task('T3', 'web: summary', 'developer', ['src/checkout/summary.tsx'])]);
  const prs = [
    { repo: 'api', number: 7, url: 'u7', author: 'ana', title: 'money fix', files: ['src/lib/money.ts', 'README.md'] },
    { repo: 'web', number: 8, url: 'u8', author: 'bo', title: 'x', files: ['src/home.tsx'] },
  ];
  assert.deepEqual(impact.humanPrOverlaps(p, prs, ['api', 'web']), [{ task: 'T1', repo: 'api', pr: 7, url: 'u7', author: 'ana', title: 'money fix', files: ['src/lib/money.ts'] }]);
});

test('fetchHumanPrs: GET-only gh list; agent branches, tracked PRs and failures are handled', () => {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    if (args.includes('o/broken')) throw new Error('HTTP 404\nmore');
    return JSON.stringify([
      { number: 1, title: 'human', url: 'https://g/o/api/pull/1', author: { login: 'ana' }, headRefName: 'fix-money', files: [{ path: 'src/lib/money.ts' }] },
      { number: 2, title: 'agent', url: 'https://g/o/api/pull/2', author: { login: 'bot' }, headRefName: 'b2a/run/T1', files: [] },
      { number: 3, title: 'tracked', url: 'https://g/o/api/pull/3', author: null, headRefName: 'x' },
      { number: 4, title: 'no files', url: 'https://g/o/api/pull/4', headRefName: 'y' },
    ]);
  };
  const r = impact.fetchHumanPrs([{ name: 'api', remote: 'o/api' }, { name: 'web' }, { name: 'old', remote: 'o/broken' }], { gh, trackedUrls: ['https://g/o/api/pull/3'] });
  assert.deepEqual(r.prs.map((p) => [p.number, p.author, p.files]), [[1, 'ana', ['src/lib/money.ts']], [4, null, []]]);
  assert.deepEqual(r.errors, ['web: no remote (owner/repo) in its repo map', 'old: gh pr list failed: HTTP 404']);
  assert.deepEqual(calls[0].slice(0, 5), ['pr', 'list', '--repo', 'o/api', '--state']);
});
