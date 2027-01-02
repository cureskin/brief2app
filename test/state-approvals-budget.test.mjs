import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpProject, readFix } from './helpers.mjs';
import * as st from '../lib/core/run/state.mjs';
import { activeRun } from '../lib/core/run/active-run.mjs';
import * as ap from '../lib/core/run/approvals.mjs';
import * as budget from '../lib/core/budget/budget.mjs';
import { writeJson, appendJsonl, readJsonl } from '../lib/util/fsutil.mjs';

function run(t) {
  const root = tmpProject(t);
  const { runId, dir } = st.createRun(root, { now: new Date('2026-12-02T10:00:00Z'), runId: '20261202-100000-abcdef' });
  return { root, runId, dir };
}

test('run id format and createRun layout, gitignore, active marker', (t) => {
  assert.match(st.newRunId(new Date('2026-01-02T03:04:05Z'), 'a1b2c3'), /^20260102-030405-a1b2c3$/);
  const { root, dir, runId } = run(t);
  assert.ok(fs.existsSync(path.join(dir, 'artifacts')));
  assert.equal(st.getActiveRun(root), runId);
  assert.match(fs.readFileSync(path.join(root, '.gitignore'), 'utf8'), /\.brief2app\/runs\//);
  assert.throws(() => st.runDir(root, '../evil'), /Invalid run id/);
  assert.throws(() => st.createRun(root, { runId }), /already exists/);
  st.clearActiveRun(root);
  assert.equal(st.getActiveRun(root), null);
});

test('atomic save validates; invalid state is rejected and file untouched', (t) => {
  const { dir } = run(t);
  const before = fs.readFileSync(st.statePath(dir), 'utf8');
  const s = st.loadState(dir);
  s.status = 'bogus';
  assert.throws(() => st.saveState(dir, s), /run-state/);
  assert.equal(fs.readFileSync(st.statePath(dir), 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
});

test('steps, stage mapping, attempts and nextStep across every stage', (t) => {
  const { dir } = run(t);
  const order = st.stepOrder(['P1', 'P2'], { selfImprove: 'on' });
  assert.deepEqual(order.slice(-4), ['release', 'gate:G4', 'retro', 'gate:G5']);
  assert.equal(st.stepOrder(['P1'], { selfImprove: 'off' }).includes('retro'), false);
  assert.equal(st.stepOrder(['P1'], { selfImprove: 'local' }).includes('gate:G5'), false);
  for (const step of order) {
    assert.equal(st.nextStep(st.loadState(dir), order), step, `resume point before ${step}`);
    st.updateStep(dir, step, 'running');
    st.updateStep(dir, step, 'done');
    assert.equal(st.loadState(dir).stage, st.stageOfStep(step));
  }
  assert.equal(st.nextStep(st.loadState(dir), order), null);
  st.updateStep(dir, 'build:P1', 'running');
  st.updateStep(dir, 'build:P1', 'failed', { error: 'boom' });
  const s = st.loadState(dir);
  assert.equal(s.steps['build:P1'].attempts, 2);
  assert.equal(s.steps['build:P1'].error, 'boom');
  assert.equal(st.nextStep(s, order), 'build:P1');
});

test('artifact hashes, change detection and downstream graph', (t) => {
  const { dir } = run(t);
  writeJson(path.join(dir, 'artifacts/requirements.json'), readFix('requirements.json'));
  writeJson(path.join(dir, 'artifacts/plan.json'), readFix('plan.json'));
  st.recordArtifact(dir, 'requirements', 'artifacts/requirements.json');
  st.recordArtifact(dir, 'plan', 'artifacts/plan.json', { dependsOn: ['requirements'] });
  assert.deepEqual(st.changedArtifacts(dir), []);
  fs.appendFileSync(path.join(dir, 'artifacts/requirements.json'), ' ');
  assert.deepEqual(st.changedArtifacts(dir), ['requirements']);
  assert.deepEqual(st.downstreamOf(st.loadState(dir), ['requirements']), ['plan']);
  assert.throws(() => st.recordArtifact(dir, 'x', 'artifacts/missing.json'), /not found/);
});

test('lock: same session re-acquires, other session blocked, stale needs force-unlock, heartbeat', (t) => {
  const { dir } = run(t);
  const now = Date.now();
  assert.ok(st.acquireLock(dir, { session: 'a', now }));
  assert.ok(st.acquireLock(dir, { session: 'a', now }));
  assert.throws(() => st.acquireLock(dir, { session: 'b', now }), /locked by session a/);
  const later = now + st.LOCK_STALE_MS + 1;
  assert.throws(() => st.acquireLock(dir, { session: 'b', now: later }), /force-unlock/);
  st.heartbeat(dir, { session: 'a', now: later });
  assert.throws(() => st.acquireLock(dir, { session: 'b', now: later + st.LOCK_STALE_MS + 1 }), /force-unlock/);
  assert.throws(() => st.acquireLock(dir, { session: 'b', now: later + 1000, forceUnlock: true }), /locked/);
  assert.ok(st.acquireLock(dir, { session: 'b', now: later + st.LOCK_STALE_MS + 1, forceUnlock: true }));
  // after takeover the stale owner can neither heartbeat (change state) nor release
  assert.throws(() => st.heartbeat(dir, { session: 'a' }), /locked by session b/);
  assert.throws(() => st.releaseLock(dir, { session: 'a' }), /locked by session b/);
  st.releaseLock(dir, { session: 'b' });
  assert.ok(st.acquireLock(dir, { session: 'c' }));
});

test('approval binding: gate digest, G3 phase rule', (t) => {
  const { dir } = run(t);
  writeJson(path.join(dir, 'artifacts/requirements.json'), readFix('requirements.json'));
  assert.throws(() => ap.recordDecision(dir, { gate: 'G1', decision: 'approve', approver: 'a', expectedSha256: 'f'.repeat(64) }), /changed since the G1 gate was presented/);
  assert.equal(ap.listDecisions(dir).length, 0);
  assert.equal(ap.recordDecision(dir, { gate: 'G1', decision: 'reject', approver: 'a', expectedSha256: 'f'.repeat(64) }).decision, 'reject');
  assert.throws(() => ap.recordDecision(dir, { gate: 'G1', phase: 'P1', decision: 'approve', approver: 'a' }), /Invalid approval/);
  fs.mkdirSync(path.join(dir, 'artifacts/phase-P1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'artifacts/phase-P1/phase-report.md'), '# P1');
  assert.throws(() => ap.recordDecision(dir, { gate: 'G3', decision: 'approve', approver: 'a' }), /does not exist|Invalid approval/);
});

test('withProjectLock: exclusive, stale lock taken over, released after', (t) => {
  const { root } = run(t);
  const lock = path.join(root, '.brief2app', 'init.lock');
  assert.equal(st.withProjectLock(root, () => {
    assert.throws(() => st.withProjectLock(root, () => 1), /Another init-run/);
    return 42;
  }), 42);
  assert.equal(fs.existsSync(lock), false);
  fs.writeFileSync(lock, '');
  assert.equal(st.withProjectLock(root, () => 1, { now: Date.now() + st.INIT_LOCK_STALE_MS + 1000 }), 1);
  assert.throws(() => st.withProjectLock(root, () => { throw new Error('boom'); }), /boom/);
  assert.equal(fs.existsSync(lock), false);
  // R19: a live owner on this host keeps the lock however old; a dead one is taken over; other hosts go by age
  const later = Date.now() + st.INIT_LOCK_STALE_MS + 1000;
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: os.hostname() }));
  assert.throws(() => st.withProjectLock(root, () => 1, { now: later }), /Another init-run/);
  fs.writeFileSync(lock, JSON.stringify({ pid: spawnSync(process.execPath, ['-e', '']).pid, host: os.hostname() }));
  assert.equal(st.withProjectLock(root, () => 1), 1);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, host: 'elsewhere' }));
  assert.throws(() => st.withProjectLock(root, () => 1), /Another init-run/);
  assert.equal(st.withProjectLock(root, () => 1, { now: later }), 1);
  // cleanup never removes a lock another init took over
  st.withProjectLock(root, () => fs.writeFileSync(lock, 'taken over'));
  assert.equal(fs.readFileSync(lock, 'utf8'), 'taken over');
  fs.rmSync(lock);
  assert.equal(st.createRun(root, { runId: '20261202-100001-abcdef', activate: false }).runId, '20261202-100001-abcdef');
  assert.equal(st.getActiveRun(root), '20261202-100000-abcdef');
});

test('approvals: hash match, invalidation of downstream approvals, append-only', (t) => {
  const { dir } = run(t);
  writeJson(path.join(dir, 'artifacts/requirements.json'), readFix('requirements.json'));
  writeJson(path.join(dir, 'artifacts/plan.json'), readFix('plan.json'));
  assert.equal(ap.isApproved(dir, 'G1'), false);
  assert.throws(() => ap.recordDecision(dir, { gate: 'G3', phase: 'P1', decision: 'approve' }), /does not exist/);
  const r1 = ap.recordDecision(dir, { gate: 'G1', decision: 'approve', approver: 'a@example.com' });
  assert.match(r1.sha256, /^[a-f0-9]{64}$/);
  ap.recordDecision(dir, { gate: 'G2', decision: 'approve', approver: 'a@example.com' });
  assert.equal(ap.isApproved(dir, 'G2'), true);

  // editing plan invalidates G2 only
  const plan = readFix('plan.json');
  plan.version = 2;
  writeJson(path.join(dir, 'artifacts/plan.json'), plan);
  assert.equal(ap.isApproved(dir, 'G1'), true);
  assert.match(ap.explain(dir, 'G2').reason, /changed since G2/);
  ap.recordDecision(dir, { gate: 'G2', decision: 'approve', approver: 'a@example.com' });
  assert.equal(ap.isApproved(dir, 'G2'), true);

  // editing requirements invalidates G1 and everything downstream
  const req = readFix('requirements.json');
  req.version = 2;
  writeJson(path.join(dir, 'artifacts/requirements.json'), req);
  assert.equal(ap.isApproved(dir, 'G1'), false);
  assert.match(ap.explain(dir, 'G2').reason, /upstream/);

  // re-approving G1 on the new requirements does not revive G2: it was reviewed against the old ones
  ap.recordDecision(dir, { gate: 'G1', decision: 'approve', approver: 'a' });
  assert.match(ap.explain(dir, 'G2').reason, /upstream artifacts\/requirements\.json changed since G2/);
  ap.recordDecision(dir, { gate: 'G2', decision: 'approve', approver: 'a' });
  assert.equal(ap.isApproved(dir, 'G2'), true);

  // G3/G4 chain
  fs.mkdirSync(path.join(dir, 'artifacts/phase-P1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'artifacts/phase-P1/phase-report.md'), '# P1');
  ap.recordDecision(dir, { gate: 'G3', phase: 'P1', decision: 'approve', approver: 'a' });
  writeJson(path.join(dir, 'artifacts/release-record.json'), { tag: 'v1', changelog: 'x', environment: 'prod', timestamp: new Date().toISOString() });
  ap.recordDecision(dir, { gate: 'G4', phases: ['P1'], decision: 'approve', approver: 'a' });
  assert.equal(ap.isApproved(dir, 'G4', { phases: ['P1'] }), true);
  fs.writeFileSync(path.join(dir, 'artifacts/phase-P1/phase-report.md'), '# P1 edited');
  assert.equal(ap.isApproved(dir, 'G4', { phases: ['P1'] }), false);

  // R13: requirements change, G1 and G2 re-approved on an unchanged plan: the old G3 stays invalid
  fs.writeFileSync(path.join(dir, 'artifacts/phase-P1/phase-report.md'), '# P1');
  assert.equal(ap.isApproved(dir, 'G3', { phase: 'P1' }), true);
  writeJson(path.join(dir, 'artifacts/requirements.json'), { ...req, version: 3 });
  ap.recordDecision(dir, { gate: 'G1', decision: 'approve', approver: 'a' });
  ap.recordDecision(dir, { gate: 'G2', decision: 'approve', approver: 'a' });
  assert.match(ap.explain(dir, 'G3', { phase: 'P1' }).reason, /upstream artifacts\/requirements\.json changed since G3/);

  // reject wins as latest decision
  ap.recordDecision(dir, { gate: 'G1', decision: 'reject', comments: 'no', approver: 'a' });
  assert.match(ap.explain(dir, 'G1').reason, /rejected: no/);

  // append-only: earlier lines are never rewritten
  const lines = fs.readFileSync(ap.approvalsPath(dir), 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 10);
  assert.equal(JSON.parse(lines[0]).gate, 'G1');
  assert.throws(() => ap.recordDecision(dir, { gate: 'G1', decision: 'maybe', approver: 'a' }), /Invalid approval/);
});

test('budget: estimate, ledger sums, 80% warning, 100% stop, overrides, unknown model priced high', (t) => {
  const { dir } = run(t);
  assert.equal(budget.estimateUsd('opus', 1e6, 1e6), 24);
  assert.equal(budget.estimateUsd('claude-sonnet-5-5[1m]', 1e6, 0), 2);
  assert.equal(budget.estimateUsd('mystery', 0, 1e6), 40);
  assert.equal(budget.estimateUsd('sonnet', 0, 0, { cacheReadTokens: 1e6, cacheWriteTokens: 1e6 }), 0.2 + 2.5);
  budget.record(dir, { role: 'architect', model: 'opus', inputTokens: 1e6, outputTokens: 1e6, phase: 'P1' });
  assert.equal(budget.check(dir, { budgets: { perRunUsdMax: 100 } }).level, 'ok');
  budget.record(dir, { role: 'developer', model: 'opus', inputTokens: 1e6, outputTokens: 2e6, phase: 'P1' });
  const t1 = budget.totals(dir);
  assert.equal(t1.usd, 24 + 44);
  assert.equal(t1.byPhase.P1, 68);
  assert.equal(budget.check(dir, { budgets: { perRunUsdMax: 80 } }).level, 'warn');
  const stop = budget.check(dir, { budgets: { perRunUsdMax: 200, perPhaseUsdMax: 60 }, phase: 'P1' });
  assert.equal(stop.level, 'stop');
  assert.match(stop.messages[0], /phase budget exhausted/);
  assert.equal(budget.check(dir, { budgets: { perPhaseUsdMax: 60 }, overrides: { perPhaseUsdMax: 1000 }, phase: 'P1' }).level, 'ok');
  assert.throws(() => budget.record(dir, { role: 'x', model: 'opus', inputTokens: -1, outputTokens: 0 }), /Invalid ledger/);
  assert.equal(budget.ledgerPhase({ stage: 'discovery' }), 'discovery');
  assert.equal(budget.ledgerPhase({ stage: 'plan' }), 'plan');
  assert.equal(budget.ledgerPhase({ stage: 'build', currentPhase: 'P2' }), 'P2');
  assert.equal(budget.ledgerPhase({ stage: 'release' }), undefined);
  assert.equal(budget.ledgerPhase(), undefined);
  process.env.B2A_PRICES_JSON = '{bad';
  t.after(() => delete process.env.B2A_PRICES_JSON);
  assert.throws(() => budget.estimateUsd('opus', 1, 1), /B2A_PRICES_JSON/);
});

test('usageFromTranscript dedupes message ids and skips seen', () => {
  const lines = [
    { message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 } } },
    { message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 5 } } },
    { message: { id: 'm2', model: 'claude-haiku-5-5', usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'user', message: { content: 'hi' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\nnot json\n';
  const seen = new Set(['m2']);
  const r = budget.usageFromTranscript(lines, seen);
  assert.deepEqual(Object.keys(r.byModel), ['claude-opus-5-5']);
  assert.equal(r.byModel['claude-opus-5-5'].inputTokens, 10);
  assert.equal(r.byModel['claude-opus-5-5'].cacheReadTokens, 100);
  assert.deepEqual(r.ids, ['m1']);
});

test('fsutil jsonl errors are readable', (t) => {
  const { dir } = run(t);
  const f = path.join(dir, 'x.jsonl');
  appendJsonl(f, { a: 1 });
  fs.appendFileSync(f, '{oops\n');
  assert.throws(() => readJsonl(f), /x\.jsonl:2/);
});

test('getActiveRun and the policy facts read the marker through one reader: a corrupt marker is corrupt for both', (t) => {
  const root = tmpProject(t);
  fs.mkdirSync(path.join(root, '.brief2app'), { recursive: true });
  fs.writeFileSync(path.join(root, '.brief2app', 'active-run'), 'not a run id\n');
  assert.deepEqual(activeRun(root), { runId: 'not a run id', dir: null, corrupt: true });
  assert.equal(st.getActiveRun(root), 'not a run id');
  fs.writeFileSync(path.join(root, '.brief2app', 'active-run'), '20261202-100000-abcdef\n');
  assert.deepEqual([activeRun(root).dir, st.getActiveRun(root)], [st.runDir(root, '20261202-100000-abcdef'), '20261202-100000-abcdef']);
  assert.throws(() => st.runDir(root, 'not a run id'), /Invalid run id/);
});
