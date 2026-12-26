// Existing projects end to end through the CLI: onboarding with G0, then a request in existing-project mode
// (triage, impact, combined gate, regression checks, plan coverage, human PRs, diff vs impact), staleness and refresh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpProject, cli, FIX, readFix, write } from './helpers.mjs';
import { git, mkRepo, commit, pkg, repoMap, systemMap } from './onboard-helpers.mjs';
import * as st from '../lib/state.mjs';
import * as ap from '../lib/approvals.mjs';
import { checkPlan as checkCompliancePlan } from '../lib/compliance.mjs';
import { renderPlan } from '../lib/plan.mjs';
import { validate } from '../lib/validate.mjs';
import { readJsonl } from '../lib/fsutil.mjs';

const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const put = (f, obj) => write(f, `${JSON.stringify(obj, null, 2)}\n`);

/** The identity the CLI records as approver when run in `cwd` (same rule as approverIdentity). */
function identityIn(cwd) {
  const r = spawnSync('git', ['config', 'user.email'], { cwd, encoding: 'utf8' });
  return (r.status === 0 && r.stdout.trim()) || process.env.USER || 'unknown';
}

/** Workspace with repos api and web and an org config naming project shop. */
function workspace(t, { approvers } = {}) {
  const root = tmpProject(t);
  mkRepo(root, 'api', { 'package.json': pkg({ test: 'jest' }), 'src/lib/money.ts': 'export const round = 1;\n', 'CLAUDE.md': '# api\n' });
  mkRepo(root, 'web', { 'package.json': pkg({ build: 'vite' }) });
  const who = approvers ?? [identityIn(root)];
  write(path.join(root, '.brief2app', 'org-config.yaml'), `schemaVersion: 1\nprojects:\n  shop:\n    repos: [api, web]\n    approvers: ${JSON.stringify(who)}\n`);
  return { root, b2a: (...a) => cli(root, a), P: path.join(root, '.brief2app', 'projects', 'shop') };
}

/** Steps 1-7 through the CLI, ending ready for G0. */
function onboardToGate({ root, b2a, P }) {
  const init = b2a('onboard', 'init', '--project', 'shop');
  assert.equal(init.code, 0, init.stderr);
  assert.deepEqual([init.json.repos, init.json.missing, init.json.next], [['api', 'web'], [], 'read-repos']);
  const step = (s, status = 'done') => { const r = b2a('onboard', 'step', 'shop', s, status); assert.equal(r.code, 0, r.stderr); return r.json; };
  step('read-repos', 'running');
  for (const r of ['api', 'web']) {
    put(path.join(P, `repo-map-${r}.json`), repoMap(r));
    const rec = b2a('onboard', 'record-repo', 'shop', r);
    assert.equal(rec.code, 0, rec.stderr);
    assert.match(rec.json.recorded.commit, /^[a-f0-9]{40}$/);
  }
  step('read-repos');
  put(path.join(P, 'system-map.json'), systemMap());
  assert.equal(b2a('onboard', 'check', 'shop').json.valid, true);
  step('system-map');
  put(path.join(P, 'adr-001.json'), { id: 'ADR-001', title: 'Sessions in Redis', status: 'accepted', source: 'recorded-from-code', context: 'Recorded from existing code: api/src/auth', decision: 'Redis sessions', consequences: 'none' });
  step('decisions');
  assert.match(b2a('onboard', 'compliance', 'shop').json.note, /no compliance frameworks/);
  step('compliance', 'skipped');
  const agents = b2a('onboard', 'agents', 'shop');
  assert.equal(agents.code, 0, agents.stderr);
  assert.deepEqual(agents.json.agents, ['api-developer', 'web-developer']);
  assert.ok(fs.existsSync(path.join(root, '.claude', 'agents', 'api-developer.md')));
  step('agents');
  step('smoke');
  const noSmoke = b2a('onboard', 'gate', 'shop');
  assert.equal(noSmoke.code, 1);
  assert.match(noSmoke.json.errors.join('\n'), /no smoke result for api/);
  assert.equal(b2a('onboard', 'smoke', 'shop', 'api', '--status', 'passed').code, 0);
  assert.equal(b2a('onboard', 'smoke', 'shop', 'web', '--status', 'failed', '--detail', 'push denied').code, 0);
}

test('onboarding: seven steps, G0 on the whole profile, then a request runs in existing-project mode', (t) => {
  const ws = workspace(t);
  const { root, b2a, P } = ws;
  onboardToGate(ws);
  const g0 = b2a('onboard', 'gate', 'shop');
  assert.equal(g0.code, 0, g0.stderr);
  assert.equal(g0.json.ready, true);
  assert.equal(g0.json.diff.firstApproval, true);
  assert.deepEqual(g0.json.smokeFailed, [{ repo: 'web', detail: 'push denied' }]);
  assert.deepEqual(g0.json.orgConfigGaps, { api: 1, web: 1 });
  assert.match(g0.json.instructions, /onboard approve shop/);
  assert.match(b2a('onboard', 'step', 'shop', 'gate:G0', 'done').stderr, /record the decision/);
  assert.equal(b2a('onboard', 'status', 'shop').json.status, 'awaiting_approval');
  const ok = b2a('onboard', 'approve', 'shop', '--comment', 'looks right');
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual([ok.json.gate, ok.json.decision, ok.json.next], ['G0', 'approve', null]);
  assert.equal(validate('project-profile.schema.json', json(path.join(P, 'project-profile.json'))).valid, true);
  assert.equal(b2a('onboard', 'stale', 'shop').json.current, true);
  assert.equal(b2a('onboard', 'stale', 'shop', '--profile-dir', P).json.current, true);
  assert.deepEqual(b2a('onboard', 'convention', 'shop', 'api', 'src/legacy/x.ts').json.source, 'folder');
  assert.equal(b2a('onboard', 'convention', 'shop', 'api', 'src/new.ts', '--new').json.path, 'src/modules/**');

  // ---- a request on the onboarded project
  const run = b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop');
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual([run.json.mode, run.json.project, run.json.profileDir, run.json.next], ['existing', 'shop', P, 'triage']);
  const { runId } = run.json;
  const R = path.join(root, '.brief2app', 'runs', runId);
  assert.ok(fs.existsSync(path.join(R, 'artifacts', 'project-profile.json')));
  let next = b2a('next', runId).json;
  assert.deepEqual([next.mode, next.requestSize, next.combinedScope], ['existing', null, false]);
  assert.deepEqual(next.steps.map((s) => s.step), ['intake', 'triage', 'impact', 'requirements', 'gate:G1', 'architecture', 'plan', 'gate:G2']);
  assert.match(b2a('step', runId, 'triage', 'done').stderr, /set the request size first/);
  assert.match(b2a('request-size', runId, 'huge').stderr, /request-size <runId> bug\|small\|large\|refactor/);
  const size = b2a('request-size', runId, 'small', '--reason', 'two repos, one helper');
  assert.equal(size.code, 0, size.stderr);
  assert.deepEqual([size.json.combinedScope, size.json.steps], [true, ['intake', 'triage', 'impact', 'requirements', 'architecture', 'plan', 'gate:G2']]);
  assert.equal(b2a('step', runId, 'triage', 'done').code, 0);

  // impact replaces discovery
  assert.match(b2a('step', runId, 'impact', 'done').stderr, /impact-report.json is missing/);
  const report = readFix('impact-report.json');
  report.flowsAtRisk = report.flowsAtRisk.filter((f) => f.id === 'FLOW-001');
  report.flowsAtRisk.push({ id: 'FLOW-077', name: 'Ghost', why: 'x', risk: 'low' });
  put(path.join(R, 'artifacts', 'impact-report.json'), report);
  const bad = b2a('impact', 'check', runId);
  assert.equal(bad.code, 1);
  assert.match(bad.json.errors.join('\n'), /FLOW-077 is not a flow of the system map/);
  report.flowsAtRisk.pop();
  put(path.join(R, 'artifacts', 'impact-report.json'), report);
  const chk = b2a('impact', 'check', runId);
  assert.equal(chk.code, 0, JSON.stringify(chk.json));
  assert.deepEqual([chk.json.flowsAtRisk, chk.json.repos, chk.json.gaps], [['FLOW-001'], ['api', 'web'], ['TGAP-001']]);
  assert.equal(b2a('step', runId, 'impact', 'done').code, 0);

  // requirements: one regression check per flow at risk (checked at the combined G2)
  const requirements = { version: 1, summary: 'Round order totals half-even.', requirements: [
    { id: 'FR-001', title: 'Half-even rounding', type: 'functional', priority: 'must', acceptance: ['2.345 rounds to 2.34'], origin: 'brief' },
  ] };
  put(path.join(R, 'artifacts', 'requirements.json'), requirements);
  b2a('record-artifact', runId, 'requirements', 'artifacts/requirements.json', '--depends-on', 'impact-report', '--schema', 'requirements.schema.json');
  b2a('step', runId, 'requirements', 'done');
  fs.copyFileSync(path.join(FIX, 'valid', 'architecture.json'), path.join(R, 'artifacts', 'architecture.json'));
  b2a('record-artifact', runId, 'architecture', 'artifacts/architecture.json', '--depends-on', 'requirements');
  b2a('step', runId, 'architecture', 'done');

  // plan: every repo of the report and a regression-test task per gap
  const task = (id, title, ownerRole, filesOwned) => ({ id, title, ownerRole, filesOwned, dependsOn: [], estimateTokens: 100000 });
  const plan = { version: 1, costForecastUsd: 2, assumptions: [], phases: [{ id: 'P1', name: 'Fix', goal: 'half-even', scope: ['FR-001'], exitCriteria: ['totals round half-even'], deliverables: ['PRs'], risks: [], previewEnv: false,
    tasks: [task('T1', 'api: half-even rounding [FR-001] - done when totals round half-even', 'api-developer', ['src/lib/**'])] }] };
  put(path.join(R, 'artifacts', 'plan.json'), plan);
  const g2bad = b2a('gate', runId, 'G2');
  assert.equal(g2bad.code, 1);
  const errs = g2bad.json.errors.join('\n');
  assert.match(errs, /names repo web, but no plan task works in it/);
  assert.match(errs, /test gap TGAP-001/);
  assert.match(errs, /flow at risk FLOW-001 \(Checkout\) has no regression check/);
  requirements.requirements.push({ id: 'NFR-001', title: 'Checkout still charges the same', type: 'non-functional', priority: 'must', acceptance: ['web:e2e/checkout.spec.ts passes'], origin: 'impact:FLOW-001' });
  put(path.join(R, 'artifacts', 'requirements.json'), requirements);
  plan.phases[0].scope.push('NFR-001');
  plan.phases[0].tasks.push(task('T2', 'web: summary rounding and checkout regression test [TGAP-001]', 'web-developer', ['src/checkout/**']));
  put(path.join(R, 'artifacts', 'plan.json'), plan);
  // open human PRs touching the same files (fake gh on PATH)
  const binDir = path.join(root, 'fakebin');
  write(path.join(binDir, 'gh'), `#!/usr/bin/env node\nconst a = process.argv.slice(2);\nif (a.includes('example-org/api')) console.log(JSON.stringify([{ number: 41, title: 'money tweak', url: 'https://github.com/example-org/api/pull/41', author: { login: 'ana' }, headRefName: 'ana/money', files: [{ path: 'src/lib/money.ts' }] }]));\nelse console.log('[]');\n`);
  fs.chmodSync(path.join(binDir, 'gh'), 0o755);
  const prs = cli(root, ['human-prs', runId], { PATH: `${binDir}${path.delimiter}${process.env.PATH}` });
  assert.equal(prs.code, 0, prs.stderr);
  assert.deepEqual(prs.json.overlaps.map((o) => [o.task, o.repo, o.pr, o.author, o.files]), [['T1', 'api', 41, 'ana', ['src/lib/money.ts']]]);
  const render = b2a('plan', 'render', runId);
  assert.equal(render.code, 0, render.stderr);
  const md = fs.readFileSync(path.join(R, 'artifacts', 'plan.md'), 'utf8');
  assert.match(md, /## Flows at risk\n\n- FLOW-001 Checkout \(high\)/);
  assert.match(md, /T1 overlaps api#41 by ana: src\/lib\/money.ts/);
  b2a('step', runId, 'plan', 'done');

  // one combined scope and plan approval
  const g1 = b2a('gate', runId, 'G1');
  assert.match(g1.json.errors.join('\n'), /scope is approved with the plan at G2/);
  const g2 = b2a('gate', runId, 'G2');
  assert.equal(g2.code, 0, JSON.stringify(g2.json));
  assert.deepEqual([g2.json.requestSize, g2.json.combinedScope, g2.json.reposTouched], ['small', true, ['api', 'web']]);
  assert.deepEqual(g2.json.flowsAtRisk.map((f) => f.id), ['FLOW-001']);
  assert.equal(g2.json.humanPrOverlaps.length, 1);
  assert.equal(b2a('approve', runId, '--gate', 'G2', '--comment', 'go').code, 0);
  const decisions = readJsonl(path.join(R, 'approvals.jsonl'));
  assert.deepEqual(decisions.map((d) => [d.gate, d.decision]), [['G1', 'approve'], ['G2', 'approve']]);
  assert.match(decisions[0].comments, /combined scope and plan approval at G2 \(request size small\): go/);
  next = b2a('next', runId).json;
  assert.deepEqual([next.g2Approved, next.step], [true, 'build:P1']);
  assert.match(b2a('request-size', runId, 'large').stderr, /cannot change after a G1 decision/);
  assert.equal(b2a('request-size', runId, 'small').code, 0);

  // the PR diff against the predicted impact
  const api = path.join(root, 'api');
  git(api, 'checkout', '-q', '-b', 'feature');
  commit(api, { 'src/lib/money.ts': 'export const round = 2;\n', 'src/orders/other.ts': 'x\n' });
  const scope = b2a('review-scope', runId, '--phase', 'P1', '--base', 'main', '--branch', 'feature', '--repo', api);
  assert.equal(scope.code, 0, scope.stderr);
  assert.deepEqual(scope.json.outsideImpact, ['src/orders/other.ts']);
  assert.deepEqual(json(path.join(R, 'artifacts', 'phase-P1', 'review-scope.json')).outsideImpact, ['src/orders/other.ts']);
  const diff = b2a('impact', 'diff', runId, '--base', 'main', '--branch', 'feature', '--repo', api, '--task', 'T1');
  assert.deepEqual([diff.json.repo, diff.json.outsideImpact], ['api', ['src/orders/other.ts']]);
  assert.match(b2a('impact', 'diff', runId, '--base', 'main').stderr, /usage/);
  assert.match(b2a('impact', 'nope', runId).stderr, /usage/);
  assert.deepEqual(json(path.join(R, 'artifacts', 'impact-drift.json')).checks.map((c) => c.where), ['phase P1', 'task T1']);
  git(api, 'checkout', '-q', 'main');
  assert.equal(b2a('finish', runId).code, 0);

  // ---- staleness: changed package scripts refuse existing-project mode until a refresh
  commit(api, { 'package.json': pkg({ test: 'vitest' }) });
  const stale = b2a('onboard', 'stale', 'shop');
  assert.equal(stale.json.current, false);
  assert.deepEqual(stale.json.stale.map((s) => [s.repo, s.changes]), [['api', ['package.json scripts changed']]]);
  const refused = b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /repo api is stale: package.json scripts changed/);
  assert.match(refused.stderr, /\/brief2app:onboard shop --refresh/);
  const refresh = b2a('onboard', 'init', '--project', 'shop', '--refresh');
  assert.equal(refresh.code, 0, refresh.stderr);
  assert.deepEqual([refresh.json.refresh, refresh.json.next], [['api'], 'read-repos']);
});

test('onboarding: missing repos, approver list, approve with changes, reject, refresh of a current profile', (t) => {
  const ws = workspace(t, { approvers: ['lead@example.com'] });
  const { root, b2a, P } = ws;
  const miss = b2a('onboard', 'init', '--project', 'shop', '--repos', 'api,web,mobile');
  assert.deepEqual([miss.json.missing, miss.json.next], [['mobile'], 'repos']);
  assert.match(b2a('onboard', 'step', 'shop', 'repos', 'done').stderr, /missing mobile/);
  assert.match(b2a('onboard', 'init', '--project', 'shop', '--repos', 'api').stderr, /already being onboarded/);
  assert.match(b2a('onboard', 'gate', 'shop').json.errors[0], /missing repos: mobile/);
  mkRepo(root, 'mobile', { 'a.txt': 'a' });
  assert.deepEqual(b2a('onboard', 'init', '--project', 'shop', '--recheck').json.missing, []);
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--restart', '--repos', 'api,web').code, 0);
  assert.match(b2a('onboard', 'next').stderr, /usage/);
  assert.match(b2a('onboard', 'bogus', 'shop').stderr, /usage/);
  assert.match(b2a('onboard', 'step', 'shop', 'smoke', 'later').stderr, /usage/);
  assert.match(b2a('onboard', 'record-repo', 'shop', 'other').stderr, /repo must be one of: api, web/);
  assert.match(b2a('onboard', 'smoke', 'shop', 'other').stderr, /repo must be one of/);
  assert.match(b2a('onboard', 'smoke', 'shop', 'api', '--status', 'maybe').stderr, /--status passed\|failed/);
  assert.match(b2a('onboard', 'convention', 'shop', 'api').stderr, /usage/);
  assert.equal(b2a('onboard', 'check', 'shop').code, 1);
  fs.rmSync(path.join(root, '.brief2app', 'onboarding'), { recursive: true });
  onboardToGate(ws);
  assert.equal(b2a('onboard', 'gate', 'shop').json.ready, true);
  // Only the listed approvers decide.
  assert.match(b2a('onboard', 'approve', 'shop').stderr, /is not an approver of this project/);
  const org = path.join(root, '.brief2app', 'org-config.yaml');
  fs.writeFileSync(org, fs.readFileSync(org, 'utf8').replace('["lead@example.com"]', JSON.stringify([identityIn(root)])));
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--recheck').code, 0); // reloads the org config
  assert.match(b2a('onboard', 'approve', 'shop', '--decision', 'maybe').stderr, /--decision/);
  assert.match(b2a('onboard', 'approve', 'shop', '--decision', 'approve_with_changes').stderr, /needs --steps/);
  // The profile changed after the gate: the decision is refused until the gate is presented again.
  write(path.join(P, 'learned-rules.md'), '- tests use a fixed clock\n');
  assert.match(b2a('onboard', 'approve', 'shop').stderr, /profile changed since "onboard gate"/);
  assert.equal(b2a('onboard', 'gate', 'shop').code, 0);
  const awc = b2a('onboard', 'approve', 'shop', '--decision', 'approve_with_changes', '--steps', 'system-map', '--comment', 'add the order-history flow');
  assert.equal(awc.code, 0, awc.stderr);
  assert.equal(awc.json.next, 'system-map');
  assert.deepEqual(awc.json.data.rerun, ['system-map']);
  assert.equal(b2a('onboard', 'stale', 'shop').json.approved, false);
  assert.match(b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop').stderr, /approved with changes/);
  assert.match(b2a('onboard', 'gate', 'shop').json.errors.join('\n'), /step system-map is pending/);
  const sm = systemMap();
  sm.flows.push({ id: 'FLOW-002', name: 'Order history', paths: ['web:src/orders/**'] });
  put(path.join(P, 'system-map.json'), sm);
  assert.equal(b2a('onboard', 'step', 'shop', 'system-map', 'done').code, 0);
  const again = b2a('onboard', 'gate', 'shop');
  assert.deepEqual([again.json.diff.firstApproval, again.json.diff.changed], [false, ['system-map.json']]);
  assert.equal(b2a('onboard', 'approve', 'shop', '--decision', 'reject', '--comment', 'wrong flows').code, 0);
  assert.equal(b2a('onboard', 'status', 'shop').json.status, 'rejected');
  assert.equal(b2a('onboard', 'gate', 'shop').code, 0);
  assert.equal(b2a('onboard', 'approve', 'shop').code, 0);
  // A current profile has nothing to refresh; an edited profile file re-presents only G0.
  assert.match(b2a('onboard', 'init', '--project', 'shop', '--refresh').json.note, /nothing to refresh/);
  write(path.join(P, 'learned-rules.md'), '- restore replaced methods\n');
  const r2 = b2a('onboard', 'init', '--project', 'shop', '--refresh');
  assert.deepEqual([r2.json.refresh, r2.json.next], [[], 'gate:G0']);
  // init-run flag checks
  assert.match(b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--profile-dir', P).stderr, /--profile-dir needs --project/);
  assert.match(b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'Bad').stderr, /kebab-case/);
});

test('refresh in a new workspace starts from the profile; a profile folder without approval cannot refresh', (t) => {
  const ws = workspace(t);
  const { root, b2a, P } = ws;
  assert.match(b2a('onboard', 'init', '--project', 'shop', '--refresh').stderr, /no approved profile/);
  onboardToGate(ws);
  b2a('onboard', 'gate', 'shop');
  assert.equal(b2a('onboard', 'approve', 'shop').code, 0);
  fs.rmSync(path.join(root, '.brief2app', 'onboarding'), { recursive: true });
  assert.match(b2a('onboard', 'stale', 'shop').stderr, /not being onboarded/);
  assert.equal(b2a('onboard', 'stale', 'shop', '--profile-dir', P).json.current, true);
  fs.rmSync(path.join(root, '.claude', 'agents'), { recursive: true });
  const agents = b2a('onboard', 'agents', 'shop', '--profile-dir', P);
  assert.equal(agents.code, 0, agents.stderr);
  assert.equal(agents.json.written.length, 2);
  assert.equal(b2a('onboard', 'convention', 'shop', 'api', 'src/legacy/a.ts', '--profile-dir', P).json.path, 'src/legacy/**');
  // The org config names a third repo: the profile is stale until it is read.
  mkRepo(root, 'worker', { 'a.txt': 'a' });
  const org = path.join(root, '.brief2app', 'org-config.yaml');
  fs.writeFileSync(org, fs.readFileSync(org, 'utf8').replace('[api, web]', '[api, web, worker]'));
  const r = b2a('onboard', 'init', '--project', 'shop', '--refresh', '--fetch');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.refresh, ['worker']);
  assert.equal(r.json.warnings.length, 2); // no origin remote to fetch from
  assert.deepEqual(b2a('onboard', 'status', 'shop').json.repos, ['api', 'web', 'worker']);
  // init-run --fetch also reports fetch failures as warnings, but the profile is stale first.
  assert.match(b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop', '--fetch').stderr, /repo worker is in the project but not in the profile/);
});

test('step order, stages and the combined scope rule for existing-project runs', () => {
  assert.deepEqual(st.stepOrder([], { mode: 'existing', size: 'bug', compliance: true }), ['intake', 'triage', 'compliance', 'impact', 'requirements', 'plan', 'gate:G2']);
  assert.deepEqual(st.stepOrder([], { mode: 'existing', size: 'refactor' }), ['intake', 'triage', 'impact', 'requirements', 'architecture', 'plan', 'gate:G2']);
  assert.deepEqual(st.stepOrder(['P1'], { mode: 'existing', size: 'large', selfImprove: 'off' }).slice(3, 9), ['requirements', 'gate:G1', 'architecture', 'plan', 'gate:G2', 'build:P1']);
  assert.deepEqual(st.stepOrder([]), ['intake', 'discovery', 'requirements', 'gate:G1', 'architecture', 'plan', 'gate:G2']);
  assert.deepEqual([st.stageOfStep('triage'), st.stageOfStep('impact')], ['intake', 'discovery']);
  assert.equal(st.combinedScope({ mode: 'existing', requestSize: 'small' }), true);
  assert.equal(st.combinedScope({ mode: 'existing' }), false);
  assert.equal(st.combinedScope({ mode: 'existing', requestSize: 'large' }), false);
  assert.equal(st.combinedScope({ requestSize: 'bug' }), false);
  assert.equal(st.combinedScope(null), false);
});

test('request-size, impact and human-prs refuse new-project runs; G0 decisions validate', (t) => {
  const root = tmpProject(t);
  const r = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(r.code, 0, r.stderr);
  for (const args of [['request-size', r.json.runId, 'bug'], ['impact', 'check', r.json.runId], ['human-prs', r.json.runId]]) {
    assert.match(cli(root, args).stderr, /existing-project runs/);
  }
  assert.equal(validate('approval.schema.json', { gate: 'G0', artifact: 'project-profile.json', sha256: 'a'.repeat(64), decision: 'approve', approver: 'x', timestamp: '2026-12-26T00:00:00Z', pluginVersion: '1' }).valid, true);
  assert.equal(ap.gateArtifact('G0'), 'project-profile.json');
});

test('compliance on existing projects: the org frameworks apply by default', () => {
  const plan = { version: 1, frameworks: [{ id: 'SOC2', applies: false, reason: 'internal only' }], requirements: [], questions: [] };
  const config = { compliance: { frameworks: ['SOC2'] } };
  assert.deepEqual(checkCompliancePlan(plan, { config }), []);
  assert.match(checkCompliancePlan(plan, { config, orgDefault: true })[0], /org's frameworks apply by default/);
});

test('plan.md lists the flows at risk and human PR overlaps first for existing projects', () => {
  const plan = readFix('plan.json');
  const md = renderPlan({ plan, impact: readFix('impact-report.json'), humanPrs: { overlaps: [{ task: 'T1', repo: 'api', pr: 3, files: ['a.ts'] }] } });
  assert.match(md, /## Flows at risk\n\n- FLOW-001 Checkout \(high\): the charged amount is the rounded order total\n- FLOW-002/);
  assert.match(md, /Repos touched: api, web\. Test gaps with a regression-test task: TGAP-001\./);
  assert.match(md, /- T1 overlaps api#3: a.ts/);
  const noGaps = { ...readFix('impact-report.json'), gaps: [], repos: [{ name: 'api', reason: 'x', new: true }] };
  assert.match(renderPlan({ plan, impact: noGaps }), /Repos touched: api \(new\)\. Test gaps with a regression-test task: none\./);
  assert.doesNotMatch(renderPlan({ plan }), /Flows at risk/);
});
