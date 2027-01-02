// Existing projects: the guards around the profile and the combined gate (review findings on the onboarding PR):
// the profile belongs to the project and stays the approved one on resume, the combined approval binds both
// digests, smoke is never skipped, onboarding keeps its org config source, links and later-step files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, cli, FIX, readFix, write } from './helpers.mjs';
import { mkRepo, pkg, repoMap, systemMap, json, put, identityIn, workspace, onboardToGate, writeRules, ENGINES_OFF } from './onboard-helpers.mjs';
import { readJsonl } from '../lib/util/fsutil.mjs';

/** Onboard project shop through G0 approval. */
function approved(ws) {
  onboardToGate(ws);
  assert.equal(ws.b2a('onboard', 'gate', 'shop').code, 0);
  const ok = ws.b2a('onboard', 'approve', 'shop');
  assert.equal(ok.code, 0, ok.stderr);
}

/** A request on shop, sized small, with impact, requirements, architecture and plan ready for the combined G2. */
function runToCombinedG2(ws) {
  const { root, b2a } = ws;
  const run = b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop');
  assert.equal(run.code, 0, run.stderr);
  const { runId } = run.json;
  const R = path.join(root, '.brief2app', 'runs', runId);
  assert.equal(b2a('request-size', runId, 'small').code, 0);
  b2a('step', runId, 'triage', 'done');
  const report = readFix('impact-report.json');
  report.flowsAtRisk = report.flowsAtRisk.filter((f) => f.id === 'FLOW-001');
  put(path.join(R, 'artifacts', 'impact-report.json'), report);
  assert.equal(b2a('impact', 'check', runId).code, 0);
  b2a('step', runId, 'impact', 'done');
  const requirements = { version: 1, summary: 'Round half-even.', requirements: [
    { id: 'FR-001', title: 'Half-even rounding', type: 'functional', priority: 'must', acceptance: ['2.345 rounds to 2.34'], origin: 'brief' },
    { id: 'NFR-001', title: 'Checkout still charges the same', type: 'non-functional', priority: 'must', acceptance: ['checkout e2e passes'], origin: 'impact:FLOW-001' },
  ] };
  put(path.join(R, 'artifacts', 'requirements.json'), requirements);
  b2a('record-artifact', runId, 'requirements', 'artifacts/requirements.json', '--depends-on', 'impact-report');
  b2a('step', runId, 'requirements', 'done');
  fs.copyFileSync(path.join(FIX, 'valid', 'architecture.json'), path.join(R, 'artifacts', 'architecture.json'));
  b2a('step', runId, 'architecture', 'done');
  const task = (id, title, ownerRole, filesOwned) => ({ id, title, ownerRole, filesOwned, dependsOn: [], estimateTokens: 100000 });
  const plan = { version: 1, costForecastUsd: 2, assumptions: [], phases: [{ id: 'P1', name: 'Fix', goal: 'half-even', scope: ['FR-001', 'NFR-001'], exitCriteria: ['totals round half-even'], deliverables: ['PRs'], risks: [], previewEnv: false,
    tasks: [task('T1', 'api: half-even rounding [FR-001]', 'api-developer', ['src/lib/**']), task('T2', 'web: checkout regression test [TGAP-001]', 'web-developer', ['src/checkout/**'])] }] };
  put(path.join(R, 'artifacts', 'plan.json'), plan);
  b2a('step', runId, 'plan', 'done');
  return { runId, R, requirements, plan };
}

test('init-run refuses an approved profile of another project; it says when no compliance profile was onboarded', (t) => {
  const ws = workspace(t);
  approved(ws);
  // Project admin shares the repos but has no profile of its own: shop's approved profile is not admin's.
  const other = ws.b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'admin', '--profile-dir', ws.P);
  assert.equal(other.code, 1);
  assert.match(other.stderr, /is the approved profile of project shop, not admin/);
  // Onboarding had no frameworks, so no compliance profile: the compliance step must collect the facts.
  const run = ws.b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop');
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.json.complianceProfile, /none in the project profile: .* questionnaire/);
  assert.equal(fs.existsSync(path.join(run.json.runDir, 'artifacts', 'compliance-profile.json')), false);
});

test('init-run copies an onboarded compliance profile and says so', (t) => {
  const ws = workspace(t);
  onboardToGate(ws);
  put(path.join(ws.P, 'compliance-profile.json'), readFix('compliance-profile.json'));
  assert.equal(ws.b2a('onboard', 'gate', 'shop').code, 0);
  assert.equal(ws.b2a('onboard', 'approve', 'shop').code, 0);
  const run = ws.b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop');
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.json.complianceProfile, 'copied from the project profile');
});

test('resume checks the live profile: an edit since G0 stops it; a newly approved revision resets the run', (t) => {
  const ws = workspace(t);
  approved(ws);
  const { b2a, P } = ws;
  const run = b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop');
  const { runId, runDir } = run.json;
  assert.equal(b2a('request-size', runId, 'small').code, 0);
  assert.equal(b2a('step', runId, 'triage', 'done').code, 0);
  const unchanged = b2a('resume', runId);
  assert.equal(unchanged.code, 0, unchanged.stderr);
  assert.equal(unchanged.json.profileUpdated, undefined);
  // The live repo map changes after init-run: agents would read files the run's manifest never approved.
  put(path.join(P, 'repo-map-api.json'), { ...json(path.join(P, 'repo-map-api.json')), purpose: 'changed after G0' });
  const refused = b2a('resume', runId);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /no longer the approved one[\s\S]*profile file repo-map-api.json changed since G0/);
  // Approved again: the run takes the new manifest, and everything after intake runs again.
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--refresh').json.next, 'gate:G0');
  assert.equal(b2a('onboard', 'gate', 'shop').code, 0);
  assert.equal(b2a('onboard', 'approve', 'shop').code, 0);
  const resumed = b2a('resume', runId);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(resumed.json.profileUpdated, true);
  assert.deepEqual(resumed.json.changedArtifacts, ['project-profile']);
  assert.ok(resumed.json.resetSteps.includes('triage'));
  assert.equal(fs.readFileSync(path.join(runDir, 'artifacts', 'project-profile.json'), 'utf8'), fs.readFileSync(path.join(P, 'project-profile.json'), 'utf8'));
});

test('resume refuses a profile folder that now holds another project', (t) => {
  const ws = workspace(t);
  approved(ws);
  const run = ws.b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop');
  const statePath = path.join(run.json.runDir, 'run-state.json');
  put(statePath, { ...json(statePath), project: 'admin' });
  assert.match(ws.b2a('resume', run.json.runId).stderr, /belongs to project shop, not admin/);
});

test('combined G2: the approval binds the requirements shown; a refused approval leaves no G1 record', (t) => {
  const ws = workspace(t);
  approved(ws);
  const { b2a } = ws;
  const { runId, R, requirements, plan } = runToCombinedG2(ws);
  const g2 = b2a('gate', runId, 'G2');
  assert.equal(g2.code, 0, JSON.stringify(g2.json));
  assert.match(g2.json.pending.scopeSha256, /^[a-f0-9]{64}$/);
  // The acceptance text changes after the gate was shown; ids, plan and checks still pass.
  requirements.requirements[0].acceptance = ['2.345 rounds to 2.35'];
  put(path.join(R, 'artifacts', 'requirements.json'), requirements);
  const scope = b2a('approve', runId, '--gate', 'G2');
  assert.equal(scope.code, 1);
  assert.match(scope.stderr, /requirements.json changed since the combined G2 gate was presented/);
  assert.deepEqual(readJsonl(path.join(R, 'approvals.jsonl')), []);
  // The plan changes after the gate (still valid): refused before G1 is appended, so the size can still change.
  assert.equal(b2a('gate', runId, 'G2').code, 0);
  plan.phases[0].risks = ['late change'];
  put(path.join(R, 'artifacts', 'plan.json'), plan);
  const planChanged = b2a('approve', runId, '--gate', 'G2');
  assert.equal(planChanged.code, 1);
  assert.match(planChanged.stderr, /plan.json changed since the G2 gate was presented/);
  assert.deepEqual(readJsonl(path.join(R, 'approvals.jsonl')), []);
  assert.equal(b2a('request-size', runId, 'bug').code, 0);
  assert.equal(b2a('request-size', runId, 'small').code, 0);
  // Presented again: the plan digest given, the scope digest taken from the pending request.
  const g2b = b2a('gate', runId, 'G2');
  const ok = b2a('approve', runId, '--gate', 'G2', '--sha256', g2b.json.sha256);
  assert.equal(ok.code, 0, ok.stderr);
  const decisions = readJsonl(path.join(R, 'approvals.jsonl'));
  assert.deepEqual(decisions.map((d) => [d.gate, d.decision]), [['G1', 'approve'], ['G2', 'approve']]);
  assert.equal(decisions[0].sha256, g2b.json.pending.scopeSha256);
});

test('combined G2 approved with explicit digests from a headless caller', (t) => {
  const ws = workspace(t);
  approved(ws);
  const { b2a } = ws;
  const { runId, R } = runToCombinedG2(ws);
  const g2 = b2a('gate', runId, 'G2', '--headless');
  fs.rmSync(path.join(R, 'pending-gate.json'));
  assert.match(b2a('approve', runId, '--gate', 'G2', '--sha256', g2.json.sha256).stderr, /no requirements digest was shown/);
  const ok = b2a('approve', runId, '--gate', 'G2', '--sha256', g2.json.sha256, '--scope-sha256', g2.json.pending.scopeSha256);
  assert.equal(ok.code, 0, ok.stderr);
});

test('compliance-review: done only when every domain agent wrote its architecture findings', (t) => {
  const root = tmpProject(t);
  const r = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  const A = path.join(r.json.runDir, 'artifacts');
  put(path.join(A, 'compliance-scope.json'), { agents: ['compliance-privacy', 'compliance-appsec'] });
  const refused = cli(root, ['step', r.json.runId, 'compliance-review', 'done']);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /run compliance-privacy, compliance-appsec in architecture mode first/);
  assert.match(cli(root, ['step', r.json.runId, 'compliance-review', 'skipped']).stderr, /Cannot mark compliance-review skipped/);
  for (const a of ['compliance-privacy', 'compliance-appsec']) put(path.join(A, `review-findings-${a}-architecture.json`), { phase: 'architecture', reviewer: a, findings: [] });
  assert.equal(cli(root, ['step', r.json.runId, 'compliance-review', 'done']).code, 0);
});

test('smoke cannot be skipped: G0 needs a result per repo (a failed one is fine)', (t) => {
  const ws = workspace(t);
  onboardToGate(ws);
  const { b2a, root } = ws;
  assert.match(b2a('onboard', 'step', 'shop', 'smoke', 'skipped').stderr, /Cannot skip smoke/);
  // A state edited to skipped (or left by an older version) still cannot reach G0.
  const sp = path.join(root, '.brief2app', 'onboarding', 'shop', 'state.json');
  const s = json(sp);
  s.steps.smoke.status = 'skipped';
  delete s.smoke;
  put(sp, s);
  const gate = b2a('onboard', 'gate', 'shop');
  assert.equal(gate.code, 1);
  assert.match(gate.json.errors.join('\n'), /step smoke was skipped/);
  assert.match(gate.json.errors.join('\n'), /no smoke result for api/);
});

test('--recheck and --refresh keep the org config onboarding started with unless replaced', (t) => {
  const root = tmpProject(t);
  mkRepo(root, 'api', { 'package.json': pkg({ test: 'jest' }) });
  const b2a = (...a) => cli(root, a);
  write(path.join(root, 'custom.yaml'), `schemaVersion: 1\n${ENGINES_OFF}projects:\n  shop:\n    repos: [api, web]\n    approvers: ["lead@example.com"]\n`);
  write(path.join(root, 'other.yaml'), `schemaVersion: 1\n${ENGINES_OFF}projects:\n  shop:\n    repos: [api, web]\n    approvers: [${JSON.stringify(identityIn(root))}]\n`);
  const eff = () => json(path.join(root, '.brief2app', 'onboarding', 'shop', 'effective-config.json')).config.projects?.shop?.approvers;
  const init = b2a('onboard', 'init', '--project', 'shop', '--org-config', path.join(root, 'custom.yaml'));
  assert.equal(init.code, 0, init.stderr);
  assert.deepEqual([init.json.missing, init.json.approvers], [['web'], ['lead@example.com']]);
  mkRepo(root, 'web', { 'a.txt': 'a' });
  const re = b2a('onboard', 'init', '--project', 'shop', '--recheck');
  assert.equal(re.code, 0, re.stderr);
  assert.deepEqual(re.json.approvers, ['lead@example.com']);
  assert.deepEqual(eff(), ['lead@example.com']);
  assert.deepEqual(json(path.join(root, '.brief2app', 'onboarding', 'shop', 'state.json')).configSources, { orgConfig: path.join(root, 'custom.yaml') });
  // An explicit replacement wins and becomes the saved source.
  assert.deepEqual(b2a('onboard', 'init', '--project', 'shop', '--recheck', '--org-config', path.join(root, 'other.yaml')).json.approvers, [identityIn(root)]);
  assert.deepEqual(b2a('onboard', 'init', '--project', 'shop', '--recheck').json.approvers, [identityIn(root)]);
});

test('profile links are refused: a symlinked file cannot feed unlisted content into a run', (t) => {
  const ws = workspace(t);
  approved(ws);
  const { b2a, P, root } = ws;
  write(path.join(root, 'outside.json'), JSON.stringify(readFix('compliance-profile.json')));
  fs.symlinkSync(path.join(root, 'outside.json'), path.join(P, 'compliance-profile.json'));
  const stale = b2a('onboard', 'stale', 'shop');
  assert.equal(stale.json.current, false);
  assert.match(stale.json.reasons.join('\n'), /profile file compliance-profile.json is a symbolic link/);
  assert.match(b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop').stderr, /is a symbolic link/);
  assert.match(b2a('onboard', 'check', 'shop').json.errors.join('\n'), /is a symbolic link/);
  fs.rmSync(path.join(P, 'compliance-profile.json'));
  fs.symlinkSync(root, path.join(P, 'linked-dir'));
  assert.match(b2a('onboard', 'stale', 'shop').json.reasons.join('\n'), /profile file linked-dir is a symbolic link/);
});

test('onboard check --step checks only what exists by then; G0 still needs everything', (t) => {
  const ws = workspace(t);
  const { b2a, P, root } = ws;
  const org = path.join(root, '.brief2app', 'org-config.yaml');
  fs.writeFileSync(org, `${fs.readFileSync(org, 'utf8')}compliance:\n  frameworks: [ISO27001]\n`);
  assert.equal(b2a('onboard', 'init', '--project', 'shop').code, 0);
  b2a('onboard', 'snapshot', 'shop');
  for (const r of ['api', 'web']) {
    put(path.join(P, `repo-map-${r}.json`), repoMap(r));
    writeRules(P, r);
    assert.equal(b2a('onboard', 'record-repo', 'shop', r).code, 0);
  }
  const early = b2a('onboard', 'check', 'shop', '--step', 'read-repos');
  assert.deepEqual([early.json.valid, early.json.upTo], [true, 'read-repos']);
  assert.match(b2a('onboard', 'check', 'shop', '--step', 'system-map').json.errors.join('\n'), /system-map.json missing/);
  put(path.join(P, 'system-map.json'), systemMap());
  const mapped = b2a('onboard', 'check', 'shop', '--step', 'system-map');
  assert.equal(mapped.code, 0, JSON.stringify(mapped.json));
  const full = b2a('onboard', 'check', 'shop');
  assert.equal(full.code, 1);
  assert.match(full.json.errors.join('\n'), /compliance-profile.json missing \(step compliance\)/);
  assert.match(b2a('onboard', 'check', 'shop', '--step', '5').json.errors.join('\n'), /compliance-profile.json missing/);
  // An invalid file present early is still reported.
  put(path.join(P, 'system-map.json'), { version: 1 });
  assert.equal(b2a('onboard', 'check', 'shop', '--step', 'read-repos').json.valid, false);
});

test('G0 approve with changes: the CLI resets the named steps, so the skill continues from next (no step done)', (t) => {
  const ws = workspace(t);
  onboardToGate(ws);
  const { b2a } = ws;
  assert.equal(b2a('onboard', 'gate', 'shop').code, 0);
  const awc = b2a('onboard', 'approve', 'shop', '--decision', 'approve_with_changes', '--steps', 'read-repos,system-map');
  assert.equal(awc.code, 0, awc.stderr);
  assert.equal(awc.json.next, 'read-repos');
  const status = b2a('onboard', 'status', 'shop').json;
  assert.deepEqual(status.steps.filter((s) => s.status === 'pending').map((s) => s.step), ['read-repos', 'system-map', 'gate:G0']);
  assert.match(b2a('onboard', 'step', 'shop', 'gate:G0', 'done').stderr, /record the decision with "onboard approve"/);
  // After a plain approval the CLI has already marked gate:G0 done: nothing is left.
  b2a('onboard', 'step', 'shop', 'read-repos', 'done');
  b2a('onboard', 'step', 'shop', 'system-map', 'done');
  assert.equal(b2a('onboard', 'gate', 'shop').code, 0);
  const ok = b2a('onboard', 'approve', 'shop');
  assert.equal(ok.json.next, null);
  assert.equal(b2a('onboard', 'status', 'shop').json.steps.at(-1).status, 'done');
});
