import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readFix, FIX } from './helpers.mjs';
import { checkPlan, parallelBatches, topoSort, globsOverlap, forecast, renderPlan } from '../lib/core/plan/plan.mjs';
import { normalize, applyDecisions, checkGapMusts } from '../lib/core/plan/gaps.mjs';

test('globsOverlap is conservative', () => {
  assert.equal(globsOverlap('src/auth/**', 'src/tasks/**'), false);
  assert.equal(globsOverlap('src/**', 'src/tasks/x.ts'), true);
  assert.equal(globsOverlap('package.json', 'package.json'), true);
  assert.equal(globsOverlap('package.json', 'src/app.ts'), false);
  assert.equal(globsOverlap('**/*.ts', 'src/a.ts'), true);
  assert.equal(globsOverlap('src/a/*.ts', 'src/ab/x.ts'), false);
});

test('parallelBatches: deps first, disjoint files, capped', () => {
  const tasks = readFix('plan.json').phases[0].tasks;
  assert.deepEqual(parallelBatches(tasks, 4), [['T1', 'T4'], ['T2', 'T3']]);
  assert.deepEqual(parallelBatches(tasks, 1), [['T1'], ['T2'], ['T3'], ['T4']]);
  const clash = [
    { id: 'A', filesOwned: ['src/**'], dependsOn: [] },
    { id: 'B', filesOwned: ['src/x.ts'], dependsOn: [] },
  ];
  assert.deepEqual(parallelBatches(clash, 4), [['A'], ['B']]);
});

test('topoSort detects cycles and unknown deps', () => {
  const bad = JSON.parse(fs.readFileSync(path.join(FIX, 'invalid', 'plan-cycle.json'), 'utf8'));
  assert.throws(() => topoSort(bad.phases[0].tasks), /cycle/);
  assert.throws(() => topoSort([{ id: 'A', dependsOn: ['Z'], filesOwned: [] }]), /unknown task Z/);
});

test('checkPlan: MVP covers musts, no could in MVP, roles exist, scope ids exist', () => {
  const plan = readFix('plan.json');
  const requirements = readFix('requirements.json');
  assert.deepEqual(checkPlan(plan, { requirements, roles: ['developer', 'devops-release'] }), []);
  const p2 = structuredClone(plan);
  p2.phases[0].scope = ['FR-001', 'FR-005'];
  p2.phases[0].tasks[0].ownerRole = 'wizard';
  p2.phases[1].scope.push('FR-999');
  const errs = checkPlan(p2, { requirements, roles: ['developer', 'devops-release'] });
  assert.ok(errs.some((e) => /missing: FR-002, FR-003/.test(e)));
  assert.ok(errs.some((e) => /remove could\/wont items: FR-005/.test(e)));
  assert.ok(errs.some((e) => /ownerRole "wizard"/.test(e)));
  assert.ok(errs.some((e) => /unknown requirement FR-999/.test(e)));
});

test('forecast + render are deterministic and flag over-budget', () => {
  const plan = readFix('plan.json');
  const f = forecast(plan, { developer: 'sonnet', 'devops-release': 'sonnet' });
  assert.equal(f.phases.length, 2);
  assert.ok(f.totalUsd > 0);
  const args = { plan, requirements: readFix('requirements.json'), architecture: readFix('architecture.json'), effective: { conflicts: [{ key: 'auth.provider', lockedBy: 'org', attemptedBy: 'brief', attemptedValue: 'x' }] }, forecastResult: f, budgets: { perPhaseUsdMax: 1, perRunUsdMax: 2 } };
  const md = renderPlan(args);
  assert.equal(md, renderPlan(args));
  assert.match(md, /### P1: MVP \(MVP\)/);
  assert.match(md, /OVER BUDGET/);
  assert.match(md, /FORECAST EXCEEDS RUN BUDGET/);
  assert.match(md, /`auth.provider` locked by org/);
  assert.match(md, /\| frameworks.backend \| fastify \| architect \|/);
});

test('gaps normalize: dedupe, never must, unverified labels, cap', () => {
  const r = readFix('gap-report.json');
  r.items.push({ ...r.items[0], id: 'GAP-004', title: 'Role-based access control for team admins!' });
  r.items.push({ ...r.items[2], id: 'GAP-005', title: 'Single sign-on', recommendedPriority: 'must', source: 'competitor', evidence: [], verification: 'verified', skepticVerdict: 'rejected' });
  const n = normalize(r, { maxItems: 3 });
  assert.equal(n.items.length, 3);
  assert.equal(n.dropped, 1);
  assert.ok(!n.items.some((i) => i.id === 'GAP-004'));
  assert.ok(!n.items.some((i) => i.recommendedPriority === 'must'));
  const sso = normalize(r, { maxItems: 25 }).items.find((i) => i.id === 'GAP-005');
  assert.equal(sso.verification, 'unverified');
  assert.equal(normalize(r, { maxItems: 25 }).items.at(-1).id, 'GAP-005');
});

test('R14 gaps normalize keeps combining marks in title keys', () => {
  const r = readFix('gap-report.json');
  r.items = [{ ...r.items[0], id: 'GAP-101', title: 'Re\u0301sume\u0301 import' }, { ...r.items[0], id: 'GAP-102', title: 'Re sume  import' }];
  assert.equal(normalize(r).items.length, 2);
});

test('gaps decisions: rejected removes requirements; musts need acceptance', () => {
  const rep = readFix('gap-report.json');
  const req = readFix('requirements.json');
  const r = applyDecisions(rep, req, { accepted: ['GAP-001'], rejected: ['GAP-003'] });
  assert.ok(!r.requirements.requirements.some((x) => x.origin === 'GAP-003'));
  assert.equal(r.requirements.version, 2);
  assert.equal(r.report.items.find((i) => i.id === 'GAP-001').humanDecision, 'accepted');
  assert.throws(() => applyDecisions(rep, req, { accepted: ['GAP-001'], rejected: ['GAP-001'] }), /both/);
  assert.throws(() => applyDecisions(rep, req, { accepted: ['GAP-099'] }), /unknown/);
  const mustReq = structuredClone(req);
  mustReq.requirements.find((x) => x.origin === 'GAP-002').priority = 'must';
  assert.equal(checkGapMusts(rep, mustReq).length, 1);
  assert.equal(checkGapMusts(applyDecisions(rep, mustReq, { accepted: ['GAP-002'] }).report, mustReq).length, 0);
});
