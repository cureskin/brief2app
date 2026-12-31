import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpProject, cli, FIX, ROOT, write } from './helpers.mjs';

function start(t, extra = []) {
  const root = tmpProject(t);
  const r = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md'), ...extra]);
  assert.equal(r.code, 0, r.stderr);
  const runId = r.json.runId;
  const R = path.join(root, '.brief2app', 'runs', runId);
  return { root, runId, R, b2a: (...a) => cli(root, a) };
}
const cp = (R, name) => fs.copyFileSync(path.join(FIX, 'valid', name), path.join(R, 'artifacts', name));

function toG2(ctx) {
  const { runId, R, b2a } = ctx;
  for (const n of ['gap-report.json', 'requirements.json', 'architecture.json', 'plan.json']) cp(R, n);
  assert.equal(b2a('gaps', 'normalize', runId).code, 0);
  for (const s of ['discovery', 'requirements']) b2a('step', runId, s, 'done');
  assert.equal(b2a('gate', runId, 'G1').json.ready, true);
  assert.equal(b2a('gaps', 'apply', runId, '--accept', 'GAP-001,GAP-002', '--reject', 'GAP-003').code, 0);
  assert.equal(b2a('approve', runId, '--gate', 'G1').code, 0);
  b2a('record-artifact', runId, 'architecture', 'artifacts/architecture.json', '--depends-on', 'requirements', '--schema', 'architecture.schema.json');
  b2a('step', runId, 'architecture', 'done');
  const render = b2a('plan', 'render', runId);
  assert.equal(render.code, 0, render.stderr);
  b2a('step', runId, 'plan', 'done');
}

test('init-run: brief + effective config, refuses a second active run', (t) => {
  const { root, R, runId, b2a } = start(t);
  const brief = JSON.parse(fs.readFileSync(path.join(R, 'artifacts', 'brief.json'), 'utf8'));
  assert.equal(brief.title, 'Team Tasks');
  assert.ok(fs.existsSync(path.join(R, 'effective-config.json')));
  assert.equal(b2a('next', runId).json.step, 'discovery');
  const again = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(again.code, 1);
  assert.match(again.stderr, /still active/);
});

test('sample brief reaches G2 with phases, exit criteria and cost forecast', (t) => {
  const ctx = start(t);
  toG2(ctx);
  const g = ctx.b2a('gate', ctx.runId, 'G2');
  assert.equal(g.json.ready, true, JSON.stringify(g.json));
  const md = fs.readFileSync(path.join(ctx.R, 'artifacts', 'plan.md'), 'utf8');
  assert.match(md, /### P1: MVP/);
  assert.match(md, /Exit criteria/);
  assert.match(md, /## Cost forecast/);
  assert.match(md, /Forecast:\*\* \d+ tokens, ~\$/);
});

test('no code before G2: step build refused; approve G2 then build allowed', (t) => {
  const ctx = start(t);
  toG2(ctx);
  const early = ctx.b2a('step', ctx.runId, 'build:P1', 'running');
  assert.equal(early.code, 1);
  assert.match(early.stderr, /G2 is not approved/);
  assert.equal(ctx.b2a('approve', ctx.runId, '--gate', 'G2').code, 0);
  assert.equal(ctx.b2a('next', ctx.runId).json.step, 'build:P1');
  assert.equal(ctx.b2a('step', ctx.runId, 'build:P1', 'running').code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.R, 'run-state.json'), 'utf8')).currentPhase, 'P1');
});

test('cannot mark a gate step done without a valid approval; G1 needs gap acceptance for musts', (t) => {
  const ctx = start(t);
  for (const n of ['gap-report.json', 'requirements.json']) cp(ctx.R, n);
  const r = ctx.b2a('step', ctx.runId, 'gate:G1', 'done');
  assert.match(r.stderr, /no decision/);
  const req = JSON.parse(fs.readFileSync(path.join(ctx.R, 'artifacts/requirements.json'), 'utf8'));
  req.requirements.find((x) => x.origin === 'GAP-002').priority = 'must';
  fs.writeFileSync(path.join(ctx.R, 'artifacts/requirements.json'), JSON.stringify(req));
  const g = ctx.b2a('gate', ctx.runId, 'G1');
  assert.equal(g.json.ready, false);
  assert.match(g.json.errors[0], /GAP-002 was not accepted/);
  assert.match(ctx.b2a('approve', ctx.runId, '--gate', 'G1').stderr, /cannot be approved/);
});

test('editing plan.json after approval invalidates G2; resume resets the gate', (t) => {
  const ctx = start(t);
  toG2(ctx);
  ctx.b2a('approve', ctx.runId, '--gate', 'G2');
  const plan = JSON.parse(fs.readFileSync(path.join(ctx.R, 'artifacts/plan.json'), 'utf8'));
  plan.assumptions.push('edited by human');
  fs.writeFileSync(path.join(ctx.R, 'artifacts/plan.json'), JSON.stringify(plan));
  assert.equal(ctx.b2a('next', ctx.runId).json.g2Approved, false);
  const r = ctx.b2a('resume', ctx.runId);
  assert.deepEqual(r.json.changedArtifacts, ['plan']);
  assert.equal(r.json.next, 'gate:G2');
});

test('headless: gate writes pending-gate, status awaiting_approval, lock released; CLI approve + resume continues', (t) => {
  const ctx = start(t, ['--headless']);
  toG2(ctx);
  const g = ctx.b2a('gate', ctx.runId, 'G2');
  assert.ok(g.json.pending);
  const pending = JSON.parse(fs.readFileSync(path.join(ctx.R, 'pending-gate.json'), 'utf8'));
  assert.equal(pending.gate, 'G2');
  assert.match(pending.instructions, /approve .* --gate G2/);
  assert.equal(ctx.b2a('status', ctx.runId).json.status, 'awaiting_approval');
  assert.ok(!fs.existsSync(path.join(ctx.R, 'lock')));
  // a different session (the approver) approves and resumes
  const approver = cli(ctx.root, ['approve', ctx.runId, '--gate', 'G2', '--comment', 'lgtm'], { B2A_SESSION: 'other' });
  assert.equal(approver.code, 0, approver.stderr);
  assert.equal(approver.json.comments, 'lgtm');
  const r = cli(ctx.root, ['resume', ctx.runId], { B2A_SESSION: 'ci-session' });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.status, 'running');
  assert.equal(r.json.next, 'build:P1');
  assert.ok(!fs.existsSync(path.join(ctx.R, 'pending-gate.json')));
});

test('killing the session mid-stage and resuming continues from the last checkpoint', (t) => {
  const ctx = start(t);
  ctx.b2a('step', ctx.runId, 'discovery', 'running');
  // session dies here; a new session resumes (lock owned by the dead session is not stale yet)
  const blocked = cli(ctx.root, ['resume', ctx.runId], { B2A_SESSION: 'new' });
  assert.equal(blocked.code, 1);
  assert.match(blocked.stderr, /locked by session test-session/);
  const lock = path.join(ctx.R, 'lock');
  const held = JSON.parse(fs.readFileSync(lock, 'utf8'));
  fs.writeFileSync(lock, JSON.stringify({ ...held, ts: Date.now() - 3 * 3600 * 1000 }));
  assert.match(cli(ctx.root, ['resume', ctx.runId], { B2A_SESSION: 'new' }).stderr, /--force-unlock/);
  const r = cli(ctx.root, ['resume', ctx.runId, '--force-unlock'], { B2A_SESSION: 'new' });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.next, 'discovery');
});

test('approve with changes / reject', (t) => {
  const ctx = start(t);
  for (const n of ['gap-report.json', 'requirements.json']) cp(ctx.R, n);
  const a = ctx.b2a('approve', ctx.runId, '--gate', 'G1', '--decision', 'approve_with_changes', '--comment', 'drop CSV');
  assert.equal(a.json.decision, 'approve_with_changes');
  assert.equal(ctx.b2a('next', ctx.runId).json.steps.find((s) => s.step === 'gate:G1').status, 'pending');
  const r = ctx.b2a('approve', ctx.runId, '--gate', 'G1', '--decision', 'reject', '--comment', 'wrong users');
  assert.equal(r.code, 0);
  const s = ctx.b2a('status', ctx.runId).json;
  assert.equal(s.status, 'rejected');
  assert.equal(s.blockedReason, 'wrong users');
  assert.equal(ctx.b2a('resume', ctx.runId).json.status, 'running');
});

test('budget: record, raise via approvals, status; plan batches; finish writes summary', (t) => {
  const ctx = start(t);
  toG2(ctx);
  ctx.b2a('approve', ctx.runId, '--gate', 'G2');
  ctx.b2a('budget', 'record', ctx.runId, '--role', 'developer', '--model', 'opus', '--in', '10000000', '--out', '6000000');
  assert.equal(ctx.b2a('budget', 'status', ctx.runId).json.level, 'ok', 'no spend cap by default');
  assert.equal(ctx.b2a('budget', 'raise', ctx.runId, '--run-usd', '100').code, 0);
  assert.equal(ctx.b2a('budget', 'status', ctx.runId).json.level, 'stop', 'opt-in cap still enforced');
  assert.equal(ctx.b2a('budget', 'raise', ctx.runId, '--run-usd', '500', '--comment', 'ok').code, 0);
  assert.equal(ctx.b2a('budget', 'status', ctx.runId).json.level, 'ok');
  assert.ok(fs.readFileSync(path.join(ctx.R, 'approvals.jsonl'), 'utf8').includes('"BUDGET"'));
  assert.deepEqual(ctx.b2a('plan', 'batches', ctx.runId, 'P1').json.batches, [['T1', 'T4'], ['T2', 'T3']]);
  const tasks = JSON.parse(fs.readFileSync(path.join(ctx.R, 'artifacts', 'plan.json'), 'utf8')).phases.find((p) => p.id === 'P1').tasks;
  assert.deepEqual(ctx.b2a('plan', 'batches', ctx.runId, 'P1').json.roles, Object.fromEntries(tasks.map((x) => [x.id, x.ownerRole])), 'the launcher starts each task as its own role');
  assert.equal(ctx.b2a('budget', 'raise', ctx.runId, '--run-usd=0').code, 64);
  const f = ctx.b2a('finish', ctx.runId);
  assert.equal(f.code, 0);
  const md = fs.readFileSync(path.join(ctx.R, 'run-summary.md'), 'utf8');
  assert.match(md, /\| G2 \| approve \|/);
  assert.match(md, /developer: \$160\.00/);
  assert.equal(fs.existsSync(path.join(ctx.root, '.brief2app', 'active-run')), false);
});

test('config: show with provenance, validate, init, migrate; profiles validate', (t) => {
  const root = tmpProject(t);
  const show = cli(root, ['config', 'show']);
  assert.equal(show.code, 0);
  assert.equal(show.json.provenance['budgets.maxParallelDevelopers'], 'defaults');
  assert.equal(show.json.config.budgets.perRunUsdMax, undefined);
  assert.equal(cli(root, ['config', 'init']).code, 0);
  assert.equal(cli(root, ['config', 'init']).code, 1);
  const v = cli(root, ['config', 'validate']);
  assert.equal(v.code, 0, v.stderr);
  assert.equal(v.json.sources[1].layer, 'project-file');
  write(path.join(root, 'old.yaml'), 'org: x\n');
  assert.equal(cli(root, ['config', 'migrate', path.join(root, 'old.yaml')]).json.changed, true);
  assert.match(fs.readFileSync(path.join(root, 'old.yaml'), 'utf8'), /^schemaVersion: 1/);
  write(path.join(root, 'bad.yaml'), 'schemaVersion: 1\nnope: 1\n');
  const bad = cli(root, ['config', 'validate', path.join(root, 'bad.yaml')]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /config error: .*nope/s);
  assert.equal(cli(root, ['profiles', 'validate']).json.valid, true);
  assert.equal(cli(root, ['nope']).code, 64);
  assert.match(cli(root, ['help']).stdout, /init-run/);
});

test('ci commands', (t) => {
  const root = tmpProject(t);
  for (const c of ['validate-profiles', 'validate-examples', 'release-check']) {
    const r = cli(ROOT, ['ci', c]);
    assert.equal(r.code, 0, `${c}: ${r.stdout}${r.stderr}`);
  }
  assert.equal(cli(ROOT, ['ci', 'check-repository'], { GITHUB_REPOSITORY: 'someone/fork' }).code, 1);
  assert.equal(cli(ROOT, ['ci', 'check-repository'], { GITHUB_REPOSITORY: 'flashsprintsolutions/brief2app' }).code, 0);
  // git-based scans on a throwaway repo
  const g = (...a) => spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@example.com'); g('config', 'user.name', 't');
  write(path.join(root, 'a.txt'), 'a\n'); g('add', '.'); g('commit', '-qm', 'a');
  g('checkout', '-qb', 'feat');
  write(path.join(root, 'hooks/x.mjs'), `const k = "ghp_${'z'.repeat(36)}";\n`); g('add', '.'); g('commit', '-qm', 'b');
  const prText = (pr, env) => cli(root, ['ci', 'pr-text', '--pr', write(path.join(root, 'pr.json'), JSON.stringify(pr))], env);
  assert.equal(prText({ title: 'feat(skills): skip UX for workers', body: 'b', comments: ['looks good'] }).code, 0);
  assert.match(prText({ title: 'Update stuff', body: '' }).json.errors[0], /Conventional Commit/);
  const leak = ['gh', 'p_', 'A'.repeat(36)].join('');
  assert.match(prText({ title: 'fix: x', body: 'ok', comments: [`token ${leak}`] }).json.errors.join(), /secret .* comment 1/);
  const si = prText({ title: 'fix: x', body: 'no sections' }, { B2A_SELF_IMPROVEMENT_PR: '1' });
  assert.equal(si.code, 1);
  assert.match(si.json.errors.join(), /## Problem/);
  assert.equal(cli(root, ['ci', 'pr-text']).code, 64);
  const sec = cli(root, ['ci', 'secrets-scan', '--base', 'main']);
  assert.equal(sec.code, 1);
  assert.equal(sec.json.secrets[0].id, 'github-token');
  const pp = cli(root, ['ci', 'protected-paths', '--base', 'main'], { B2A_SELF_IMPROVEMENT_PR: '1' });
  assert.deepEqual(pp.json.sensitive, ['hooks/x.mjs']);
  assert.equal(pp.code, 1);
});

test('hook scripts fail closed on unparseable input', () => {
  for (const h of ['policy-guard', 'git-guard', 'artifact-check']) {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'scripts', `${h}.mjs`)], { input: '{broken', encoding: 'utf8' });
    assert.equal(r.status, 2, h);
    assert.match(r.stderr, /failing closed/);
  }
  const b = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'scripts', 'budget-check.mjs')], { input: '{broken', encoding: 'utf8' });
  assert.equal(b.status, 0);
});
