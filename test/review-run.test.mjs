// Run state, approvals and CLI fixes from review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpProject, cli, FIX, ROOT, write } from './helpers.mjs';
import { validate } from '../lib/util/validate.mjs';
import { checkProfile } from '../lib/core/profiles/catalog.mjs';
import { UI_FILE, isUiFile } from '../lib/core/proof/ui-files.mjs';

function start(t, { before } = {}) {
  const root = tmpProject(t);
  before?.(root);
  const r = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(r.code, 0, r.stderr);
  const runId = r.json.runId;
  const R = path.join(root, '.brief2app', 'runs', runId);
  return { root, runId, R, b2a: (...a) => cli(root, a) };
}
const cp = (R, name) => fs.copyFileSync(path.join(FIX, 'valid', name), path.join(R, 'artifacts', name));
const readState = (R) => JSON.parse(fs.readFileSync(path.join(R, 'run-state.json'), 'utf8'));
const writeState = (R, s) => fs.writeFileSync(path.join(R, 'run-state.json'), JSON.stringify(s));

function toG2({ runId, R, b2a }) {
  for (const n of ['gap-report.json', 'requirements.json', 'architecture.json', 'plan.json']) cp(R, n);
  assert.equal(b2a('gaps', 'normalize', runId).code, 0);
  assert.equal(b2a('gate', runId, 'G1').json.ready, true);
  assert.equal(b2a('gaps', 'apply', runId, '--accept', 'GAP-001,GAP-002', '--reject', 'GAP-003').code, 0);
  const g1 = b2a('approve', runId, '--gate', 'G1');
  assert.equal(g1.code, 0, g1.stderr);
  b2a('record-artifact', runId, 'architecture', 'artifacts/architecture.json', '--depends-on', 'requirements');
  assert.equal(b2a('plan', 'render', runId).code, 0);
}

test('#5 plan edit after a completed phase resets the phase steps', (t) => {
  const ctx = start(t);
  toG2(ctx);
  ctx.b2a('approve', ctx.runId, '--gate', 'G2');
  for (const s of ['discovery', 'requirements', 'architecture', 'plan', 'build:P1']) ctx.b2a('step', ctx.runId, s, 'done');
  const plan = JSON.parse(fs.readFileSync(path.join(ctx.R, 'artifacts/plan.json'), 'utf8'));
  plan.assumptions.push('edited');
  fs.writeFileSync(path.join(ctx.R, 'artifacts/plan.json'), JSON.stringify(plan));
  const r = ctx.b2a('resume', ctx.runId);
  assert.ok(r.json.resetSteps.includes('build:P1'), JSON.stringify(r.json));
  ctx.b2a('approve', ctx.runId, '--gate', 'G2');
  assert.equal(ctx.b2a('next', ctx.runId).json.step, 'build:P1');
});

test('#6 budget raise keeps the run blocked while spend still exceeds a limit', (t) => {
  const ctx = start(t);
  ctx.b2a('budget', 'record', ctx.runId, '--role', 'developer', '--model', 'opus', '--in', '10000000', '--out', '6000000');
  const s = readState(ctx.R);
  writeState(ctx.R, { ...s, status: 'blocked', blockedReason: 'budget' });
  const low = ctx.b2a('budget', 'raise', ctx.runId, '--run-usd', '100');
  assert.equal(low.code, 0, low.stderr);
  assert.equal(low.json.level, 'stop');
  assert.equal(readState(ctx.R).status, 'blocked');
  assert.equal(readState(ctx.R).budgetOverrides.perRunUsdMax, 100);
  assert.equal(ctx.b2a('budget', 'raise', ctx.runId, '--run-usd', '500').json.status, 'running');
});

test('#7 plan check and forecast use org extension profiles from the run config', (t) => {
  const ctx = start(t, { before: (root) => {
    const dev = fs.readFileSync(path.join(ROOT, 'agents/delivery/developer.md'), 'utf8');
    write(path.join(root, 'ext/rust-dev.md'), dev.replace(/^name: developer$/m, 'name: rust-dev').replace(/^ {2}role: developer$/m, '  role: rust-dev').replace(/^model: sonnet$/m, 'model: opus').replace(/^ {2}modelTier: build$/m, '  modelTier: planning'));
    write(path.join(root, '.brief2app/org-config.yaml'), `schemaVersion: 1\nextensions:\n  agentProfiles: ${path.join(root, 'ext')}\n`);
  } });
  toG2(ctx);
  const planFile = path.join(ctx.R, 'artifacts/plan.json');
  const base = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  const before = ctx.b2a('plan', 'render', ctx.runId).json.forecast.totalUsd;
  for (const task of base.phases[0].tasks) task.ownerRole = 'rust-dev';
  fs.writeFileSync(planFile, JSON.stringify(base));
  const check = ctx.b2a('plan', 'check', ctx.runId);
  assert.equal(check.json.valid, true, JSON.stringify(check.json));
  assert.ok(ctx.b2a('plan', 'render', ctx.runId).json.forecast.totalUsd > before, 'opus extension role priced above sonnet');
});

test('#8/#11 init-run publishes the active run only when intake is complete; busy init lock refuses', (t) => {
  const root = tmpProject(t);
  write(path.join(root, '.brief2app/init.lock'), '');
  const busy = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(busy.code, 1);
  assert.match(busy.stderr, /Another init-run/);
  assert.equal(fs.existsSync(path.join(root, '.brief2app/active-run')), false);
  assert.deepEqual(fs.existsSync(path.join(root, '.brief2app/runs')) ? fs.readdirSync(path.join(root, '.brief2app/runs')) : [], []);
  fs.rmSync(path.join(root, '.brief2app/init.lock'));
  const ok = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(fs.readFileSync(path.join(root, '.brief2app/active-run'), 'utf8').trim(), ok.json.runId);
  assert.equal(fs.existsSync(path.join(root, '.brief2app/init.lock')), false);
});

test('#10 profiles reports config errors instead of ignoring them', (t) => {
  const root = tmpProject(t);
  write(path.join(root, '.brief2app/org-config.yaml'), 'schemaVersion: 1\nnope: 1\n');
  const r = cli(root, ['profiles', 'list']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /config error: .*nope/s);
});

test('#12 a session that lost the lock cannot change steps or finish', (t) => {
  const ctx = start(t);
  const lock = path.join(ctx.R, 'lock');
  fs.writeFileSync(lock, JSON.stringify({ session: 'other', host: 'h', ts: Date.now() }));
  const r = ctx.b2a('step', ctx.runId, 'discovery', 'running');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /locked by session other/);
  assert.equal(readState(ctx.R).steps.discovery, undefined);
  assert.match(ctx.b2a('finish', ctx.runId).stderr, /locked by session other/);
  assert.ok(fs.existsSync(lock));
});

test('#16 approval refused when the artifact changed after the gate; pending request kept', (t) => {
  const ctx = start(t);
  toG2(ctx);
  assert.ok(ctx.b2a('gate', ctx.runId, 'G2').json.pending);
  const planFile = path.join(ctx.R, 'artifacts/plan.json');
  const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
  plan.assumptions.push('sneaky');
  fs.writeFileSync(planFile, JSON.stringify(plan));
  const r = ctx.b2a('approve', ctx.runId, '--gate', 'G2');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /changed since the G2 gate was presented/);
  assert.ok(fs.existsSync(path.join(ctx.R, 'pending-gate.json')));
  const g = ctx.b2a('gate', ctx.runId, 'G2');
  assert.equal(ctx.b2a('approve', ctx.runId, '--gate', 'G2', '--sha256', g.json.sha256).code, 0);
});

test('#17 G2 is invalid after requirements change, even once G1 is re-approved', (t) => {
  const ctx = start(t);
  toG2(ctx);
  assert.equal(ctx.b2a('approve', ctx.runId, '--gate', 'G2').code, 0);
  const reqFile = path.join(ctx.R, 'artifacts/requirements.json');
  const req = JSON.parse(fs.readFileSync(reqFile, 'utf8'));
  req.version = 2;
  fs.writeFileSync(reqFile, JSON.stringify(req));
  assert.equal(ctx.b2a('approve', ctx.runId, '--gate', 'G1').code, 0);
  assert.equal(ctx.b2a('next', ctx.runId).json.g2Approved, false);
});

test('#25 G3 derives QA success from checks and exit criteria; #51 phase only for G3', (t) => {
  const ctx = start(t);
  toG2(ctx);
  ctx.b2a('approve', ctx.runId, '--gate', 'G2');
  const P = path.join(ctx.R, 'artifacts/phase-P1');
  write(path.join(P, 'phase-report.md'), '# P1');
  for (const r of ['code-reviewer', 'security-reviewer']) write(path.join(P, `review-findings-${r}.json`), JSON.stringify({ findings: [] }));
  const qa = { phase: 'P1', passed: true, checks: [{ name: 'test', command: 'npm test', passed: true }], exitCriteria: [{ criterion: 'works', met: false }] };
  write(path.join(P, 'qa-report.json'), JSON.stringify(qa));
  const bad = ctx.b2a('gate', ctx.runId, 'G3', '--phase', 'P1');
  assert.equal(bad.json.ready, false);
  assert.ok(bad.json.errors.some((e) => /qa-report\.json/.test(e)), JSON.stringify(bad.json));
  write(path.join(P, 'qa-report.json'), JSON.stringify({ ...qa, passed: false, exitCriteria: [{ criterion: 'works', met: true }] }));
  assert.match(ctx.b2a('gate', ctx.runId, 'G3', '--phase', 'P1').json.errors.join(), /QA for P1 has not passed/);
  write(path.join(P, 'qa-report.json'), JSON.stringify({ ...qa, exitCriteria: [{ criterion: 'works', met: true }] }));
  assert.equal(ctx.b2a('gate', ctx.runId, 'G3', '--phase', 'P1').json.ready, true);
  // optional observability review: absent is fine, blocking findings block G3
  write(path.join(P, 'review-findings-observability.json'), JSON.stringify({ findings: [{ severity: 'blocking' }] }));
  assert.match(ctx.b2a('gate', ctx.runId, 'G3', '--phase', 'P1').json.errors.join(), /observability has blocking findings/);
  fs.rmSync(path.join(P, 'review-findings-observability.json'));
  // optional ux-reviewer review (runs only for UI changes): absent is fine, blocking findings block G3
  const ux = (severity) => JSON.stringify({ phase: 'P1', reviewer: 'ux-reviewer', findings: [{ id: 'UX-001', severity, file: 'src/pages/Release.tsx', summary: 'one version box for many apps', screen: 'Release sign-off', element: 'Build or version', rule: 'Cardinality', scenario: 'a release with 3 apps on 3 versions: the dialog takes one version', fix: 'one version per app' }] });
  write(path.join(P, 'review-findings-ux-reviewer.json'), ux('blocking'));
  assert.match(ctx.b2a('gate', ctx.runId, 'G3', '--phase', 'P1').json.errors.join(), /ux-reviewer has blocking findings/);
  write(path.join(P, 'review-findings-ux-reviewer.json'), ux('major'));
  assert.equal(ctx.b2a('gate', ctx.runId, 'G3', '--phase', 'P1').json.ready, true);
  fs.rmSync(path.join(P, 'review-findings-ux-reviewer.json'));
  assert.equal(ctx.b2a('gate', ctx.runId, 'G3').code, 64);
  assert.equal(ctx.b2a('gate', ctx.runId, 'G2', '--phase', 'P1').code, 64);
  assert.equal(ctx.b2a('approve', ctx.runId, '--gate', 'G2', '--phase', 'P1').code, 64);
});

test('G3 requires valid ux-reviewer findings for a UI phase; review-scope resets them each round', (t) => {
  const ctx = start(t);
  toG2(ctx);
  ctx.b2a('approve', ctx.runId, '--gate', 'G2');
  const P = path.join(ctx.R, 'artifacts/phase-P1');
  write(path.join(P, 'phase-report.md'), '# P1');
  for (const r of ['code-reviewer', 'security-reviewer']) write(path.join(P, `review-findings-${r}.json`), JSON.stringify({ findings: [] }));
  write(path.join(P, 'qa-report.json'), JSON.stringify({ phase: 'P1', passed: true, checks: [{ name: 'test', command: 'npm test', passed: true }], exitCriteria: [{ criterion: 'works', met: true }] }));
  const uxFile = path.join(P, 'review-findings-ux-reviewer.json');
  const uxFindings = (severity) => JSON.stringify({ phase: 'P1', reviewer: 'ux-reviewer', findings: [{ id: 'UX-001', severity, file: 'src/pages/a.tsx', summary: 's' }] });
  const g3 = () => ctx.b2a('gate', ctx.runId, 'G3', '--phase', 'P1').json;
  const git = (...a) => { const r = spawnSync('git', ['-C', ctx.root, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't');
  write(path.join(ctx.root, 'README.md'), 'x'); git('add', 'README.md'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'b2a/x/phase-P1');
  write(path.join(ctx.root, 'src/services/release.ts'), 'export {}'); git('add', 'src'); git('commit', '-qm', 'api');
  const scope = () => ctx.b2a('review-scope', ctx.runId, '--phase', 'P1', '--base', 'main', '--branch', 'b2a/x/phase-P1').json;

  // A round that changes no UI file replaces an earlier round's blocking UX findings with an empty, valid file.
  write(uxFile, uxFindings('blocking'));
  const api = scope();
  assert.deepEqual([api.uiChanged, api.changedFiles], [false, ['src/services/release.ts']]);
  assert.deepEqual(JSON.parse(fs.readFileSync(uxFile, 'utf8')), { phase: 'P1', reviewer: 'ux-reviewer', findings: [] });
  assert.equal(g3().ready, true);

  // The repo's role in the project profile decides what is UI code: a ui repo's service file is a UI change, an api repo's is not.
  const stateFile = path.join(ctx.R, 'run-state.json');
  const profile = path.join(ctx.root, 'profile');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  write(stateFile, JSON.stringify({ ...state, profileDir: profile }));
  write(path.join(profile, 'system-map.json'), JSON.stringify({ repos: [{ name: path.basename(ctx.root), role: 'web app' }] }));
  assert.deepEqual([scope().uiChanged, scope().uiFiles], [true, ['src/services/release.ts']]);
  write(path.join(profile, 'system-map.json'), JSON.stringify({ repos: [{ name: path.basename(ctx.root), role: 'api' }] }));
  assert.equal(scope().uiChanged, false);
  write(stateFile, JSON.stringify(state));

  // A UI round clears the file: a failed or skipped ux run leaves G3 not ready.
  write(path.join(ctx.root, 'templates/release.ejs'), '<p></p>'); git('add', 'templates'); git('commit', '-qm', 'ui');
  const ui = scope();
  assert.deepEqual([ui.uiChanged, ui.uiFiles], [true, ['templates/release.ejs']]);
  assert.equal(fs.existsSync(uxFile), false);
  assert.match(g3().errors.join(), /ux-reviewer findings missing for P1/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(P, 'review-scope.json'), 'utf8')).uiChanged, true);

  // The file must match the schema before its severities count.
  write(uxFile, uxFindings('Blocking'));
  assert.match(g3().errors.join(), /review-findings-ux-reviewer\.json: .*severity/);
  write(uxFile, JSON.stringify({ findings: [] }));
  assert.match(g3().errors.join(), /review-findings-ux-reviewer\.json: .*(phase|reviewer)/);
  write(uxFile, uxFindings('blocking'));
  assert.match(g3().errors.join(), /ux-reviewer has blocking findings/);
  write(uxFile, uxFindings('major'));
  assert.equal(g3().ready, true);

  // Without review-scope.json, a run with a UX spec needs the UX review.
  fs.rmSync(path.join(P, 'review-scope.json'));
  fs.rmSync(uxFile);
  assert.equal(g3().ready, true, 'no UI in this run');
  write(path.join(ctx.R, 'artifacts/ux-spec.md'), '# UX');
  assert.match(g3().errors.join(), /ux-reviewer findings missing/);

  // Continuous flow: PR-mode files (one per UI task) stand in for the phase file; each must be valid and non-blocking.
  const taskFile = (id) => path.join(P, `review-findings-ux-reviewer-${id}.json`);
  write(taskFile('T2.ui-a'), uxFindings('major'));
  assert.equal(g3().ready, true, 'a PR-mode UX review satisfies the requirement');
  write(taskFile('T2.ui-b'), uxFindings('blocking'));
  assert.match(g3().errors.join(), /ux-reviewer has blocking findings for P1 \(review-findings-ux-reviewer-T2\.ui-b\.json\)/);
  write(taskFile('T2.ui-b'), JSON.stringify({ findings: [] }));
  assert.match(g3().errors.join(), /review-findings-ux-reviewer-T2\.ui-b\.json: /);
  write(taskFile('T2.ui-b'), uxFindings('minor'));
  write(uxFile, uxFindings('major'));
  assert.equal(g3().ready, true, 'phase and task files together');
  write(path.join(P, 'review-findings-ux-reviewer-notes.md'), 'not a findings file');
  assert.equal(g3().ready, true);

  // A phase scope with UI changes needs this round's phase file, even when PR-mode files exist.
  fs.rmSync(uxFile);
  write(path.join(P, 'review-scope.json'), JSON.stringify({ phase: 'P1', uiChanged: true }));
  assert.match(g3().errors.join(), /ux-reviewer findings missing for P1 \(UI files changed/);
  fs.rmSync(path.join(P, 'review-scope.json'));
  assert.equal(g3().ready, true);

  // Tracked UI PRs marked for review need their own file; a task whose PRs all closed unmerged is dropped.
  const tracker = path.join(ctx.R, 'artifacts/pr-tracker.json');
  const prs = (extra) => write(tracker, JSON.stringify({ prs: { 'o/ui#1': { taskId: 'T2.ui-a', lane: 'ui', state: 'merged', uxReviewPhase: 'P1' }, 'o/ui#2': { taskId: 'T2.ui-c', lane: 'ui', state: 'open', uxReviewPhase: 'P1' }, ...extra } }));
  prs({});
  assert.match(g3().errors.join(), /ux-reviewer findings missing for P1 task T2\.ui-c/);
  write(taskFile('T2.ui-c'), uxFindings('blocking'));
  assert.match(g3().errors.join(), /blocking findings for P1 \(review-findings-ux-reviewer-T2\.ui-c\.json\)/);
  prs({ 'o/ui#2': { taskId: 'T2.ui-c', lane: 'ui', state: 'closed', uxReviewPhase: 'P1' } });
  assert.equal(g3().ready, true, 'a dropped task neither needs a review nor blocks');
  prs({ 'o/ui#2': { taskId: 'T2.ui-c', lane: 'ui', state: 'closed', uxReviewPhase: 'P1' }, 'o/ui#3': { taskId: 'T2.ui-c', lane: 'ui', state: 'open' } });
  assert.match(g3().errors.join(), /blocking findings .*T2\.ui-c/, 'redone task: its findings count again');
  fs.rmSync(tracker); fs.rmSync(taskFile('T2.ui-c'));
  assert.equal(ctx.b2a('review-scope', ctx.runId, '--phase', 'P1').code, 64);
  assert.equal(ctx.b2a('review-scope', ctx.runId, '--phase', '../x', '--base', 'main', '--branch', 'b2a/x/phase-P1').code, 64);
  assert.equal(ctx.b2a('review-scope', ctx.runId, '--phase', 'P1', '--base=--output=x', '--branch', 'b2a/x/phase-P1').code, 64);
});

test('review-scope counts a renamed UI file by its old path and reads non-ASCII names', (t) => {
  const ctx = start(t);
  const git = (...a) => { const r = spawnSync('git', ['-C', ctx.root, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't');
  write(path.join(ctx.root, 'landing.html'), '<h1>Hello</h1>\n'.repeat(20)); git('add', 'landing.html'); git('commit', '-qm', 'base');
  const scope = (branch) => ctx.b2a('review-scope', ctx.runId, '--phase', 'P1', '--base', 'main', '--branch', branch).json;
  git('checkout', '-qb', 'rename'); git('mv', 'landing.html', 'landing.txt'); git('commit', '-qm', 'rename');
  const renamed = scope('rename');
  assert.equal(renamed.uiChanged, true);
  assert.deepEqual([renamed.uiFiles, renamed.changedFiles.sort()], [['landing.html'], ['landing.html', 'landing.txt']]);
  git('checkout', '-q', 'main'); git('checkout', '-qb', 'accent');
  write(path.join(ctx.root, 'styles/café.css'), 'a{}'); git('add', 'styles'); git('commit', '-qm', 'accent');
  const accent = scope('accent');
  assert.deepEqual([accent.uiChanged, accent.uiFiles], [true, ['styles/café.css']]);
});

test('UI file pattern: screens, styles and templates; parallel-review keeps the same literal', () => {
  for (const f of ['src/pages/Release.tsx', 'apps/web/src/components/table.ts', 'styles/app.scss', 'public/index.html', 'templates/release.ejs',
    'views/index.pug', 'src/emails/welcome.hbs', 'layouts/default.liquid', 'src/App.svelte', 'src/pages/index.astro', 'site/base.njk', 'app/views/home.erb']) {
    assert.equal(isUiFile(f), true, f);
  }
  for (const f of ['src/services/release.ts', 'test/release.test.ts', 'README.md', 'package.json']) assert.equal(isUiFile(f), false, f);
  const wf = fs.readFileSync(path.join(ROOT, 'workflows/parallel-review.js'), 'utf8').match(/^const UI_FILE = (\/.*\/i)$/m)[1];
  assert.equal(wf, `/${UI_FILE.source}/i`);
});

test('ux-reviewer profile: valid review-tier opus profile, read-only on code, walks the logic checklist', () => {
  const file = 'agents/review/ux-reviewer.md';
  const r = checkProfile(fs.readFileSync(path.join(ROOT, file), 'utf8'), file);
  assert.deepEqual(r.errors, []);
  const { frontmatter: fm, x } = r.profile;
  assert.deepEqual([x.role, x.tier, fm.model, fm.effort], ['ux-reviewer', 'review', 'opus', 'high']);
  const tools = fm.tools.split(',').map((t) => t.trim());
  assert.deepEqual(tools.sort(), ['Bash(git diff *)', 'Bash(git log *)', 'Glob', 'Grep', 'Read', 'Write']);
  assert.ok(x.outputs.some((o) => o.schema === 'review-findings.schema.json'));
  const body = fs.readFileSync(path.join(ROOT, file), 'utf8');
  for (const rule of ['Cardinality', 'CRUD completeness', 'One home per fact', 'One term per concept', 'Settings respected', 'Async work', 'First run', 'Errors and retries', 'Data for every section', 'States and variants']) assert.match(body, new RegExp(`\\*\\*${rule}\\.\\*\\*`), rule);
  assert.match(body, /## Contract[\s\S]*```json\n\{"status": "done"/);
  assert.match(fs.readFileSync(path.join(ROOT, 'agents/delivery/designer-ux.md'), 'utf8'), /\*\*Logic checks\.\*\*/);
});

test('review-findings schema accepts ux-reviewer findings with screen, element, rule and scenario', () => {
  const f = JSON.parse(fs.readFileSync(path.join(FIX, 'valid', 'review-findings.json'), 'utf8'));
  assert.deepEqual(validate('review-findings.schema.json', f).errors ?? [], []);
  assert.equal(validate('review-findings.schema.json', { ...f, reviewer: 'design-critic' }).valid, false, 'unknown reviewer');
  const { file, ...noFile } = f.findings[0];
  assert.ok(file);
  assert.equal(validate('review-findings.schema.json', { ...f, findings: [noFile] }).valid, false, 'file stays required');
  assert.equal(validate('review-findings.schema.json', { ...f, findings: [{ ...f.findings[0], scenario: 3 }] }).valid, false);
});

test('#47 finish writes a summary with the final status; R4 not done without approvals', (t) => {
  const ctx = start(t);
  const s = readState(ctx.R);
  for (const step of ['intake', 'discovery', 'requirements', 'gate:G1', 'architecture', 'plan', 'gate:G2']) s.steps[step] = { status: 'done' };
  writeState(ctx.R, s);
  assert.equal(ctx.b2a('finish', ctx.runId).json.status, 'running', 'gate steps marked done without approvals');
  assert.match(fs.readFileSync(path.join(ctx.R, 'run-summary.md'), 'utf8'), /Status: running · stage: intake/);
});

test('R4 finish does not mark done when an invalidated G2 hides pending phase steps', (t) => {
  const ctx = start(t);
  toG2(ctx);
  assert.equal(ctx.b2a('approve', ctx.runId, '--gate', 'G2').code, 0);
  const s = readState(ctx.R);
  for (const step of ['intake', 'discovery', 'requirements', 'gate:G1', 'architecture', 'plan', 'gate:G2']) s.steps[step] = { status: 'done' };
  writeState(ctx.R, s);
  const planFile = path.join(ctx.R, 'artifacts/plan.json');
  fs.writeFileSync(planFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(planFile, 'utf8')), assumptions: ['edited'] }));
  assert.equal(ctx.b2a('next', ctx.runId).json.step, null, 'dispatch order hides phase steps');
  assert.equal(ctx.b2a('finish', ctx.runId).json.status, 'running');
});

test('R3 a session that lost the lock cannot write a pending gate', (t) => {
  const ctx = start(t);
  for (const n of ['gap-report.json', 'requirements.json']) cp(ctx.R, n);
  fs.writeFileSync(path.join(ctx.R, 'lock'), JSON.stringify({ session: 'other', host: 'h', ts: Date.now() }));
  const r = ctx.b2a('gate', ctx.runId, 'G1');
  assert.equal(r.code, 1);
  assert.match(r.stderr, /locked by session other/);
  assert.equal(fs.existsSync(path.join(ctx.R, 'pending-gate.json')), false);
  assert.notEqual(readState(ctx.R).status, 'awaiting_approval');
});

test('#48 a refused build step does not change the recorded phase', (t) => {
  const ctx = start(t);
  assert.equal(ctx.b2a('step', ctx.runId, 'build:P2', 'running').code, 1);
  assert.equal(readState(ctx.R).currentPhase, undefined);
});

test('#19 gate --headless releases the lock on a non-headless run, ownership-checked', (t) => {
  const ctx = start(t);
  for (const n of ['gap-report.json', 'requirements.json']) cp(ctx.R, n);
  const lock = path.join(ctx.R, 'lock');
  assert.ok(ctx.b2a('gate', ctx.runId, 'G1').json.pending);
  assert.ok(fs.existsSync(lock), 'interactive gate keeps the lock');
  const other = cli(ctx.root, ['gate', ctx.runId, 'G1', '--headless'], { B2A_SESSION: 'intruder' });
  assert.equal(other.code, 1);
  assert.match(other.stderr, /locked by session test-session/);
  assert.ok(fs.existsSync(lock));
  assert.equal(ctx.b2a('gate', ctx.runId, 'G1', '--headless').code, 0);
  assert.equal(fs.existsSync(lock), false);
});
