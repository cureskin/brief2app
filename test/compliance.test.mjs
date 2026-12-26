// Compliance: org frameworks, compliance profile and plan, generated compliance-<id> agents, routing and gates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpProject, cli, FIX, ROOT, write, readFix } from './helpers.mjs';
import { validate } from '../lib/validate.mjs';
import { checkProfile } from '../lib/profiles.mjs';
import { resolveConfig, ConfigError } from '../lib/resolve-config.mjs';
import { stepOrder, stageOfStep } from '../lib/state.mjs';
import * as compliance from '../lib/compliance.mjs';

const ORG = 'schemaVersion: 1\ncompliance: { frameworks: [ISO27001, DPDP], lock: true }\n';
const config = { compliance: { frameworks: ['ISO27001', 'DPDP'], blockOn: ['blocking'] } };
const clone = (v) => JSON.parse(JSON.stringify(v));

test('every framework id in the schema has a knowledge file, and every file is in the enum', () => {
  const files = fs.readdirSync(compliance.FRAMEWORKS_DIR).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, '')).sort();
  assert.deepEqual([...compliance.frameworkIds()].sort(), files);
  assert.deepEqual(compliance.frameworkIds(), ['ISO27001', 'DPDP']);
});

test('knowledge files: stable control ids with stage, check and evidence; applicability and the legal-advice note', () => {
  const stages = ['requirements', 'architecture', 'build', 'release'];
  for (const id of compliance.frameworkIds()) {
    const k = compliance.knowledge(id);
    const text = fs.readFileSync(k.file, 'utf8');
    assert.match(text, /^## Applicability$/m, id);
    assert.match(text, /Not legal (or certification )?advice/, id);
    assert.ok(k.controls.length >= 10, `${id} has ${k.controls.length} controls`);
    const ids = k.controls.map((c) => c.id);
    assert.equal(new Set(ids).size, ids.length, `${id} control ids are unique`);
    for (const c of k.controls) {
      assert.ok(c.id.startsWith(`${id}-`), c.id);
      assert.ok(c.stages.length && c.stages.every((s) => stages.includes(s)), `${c.id} stages ${c.stages}`);
      assert.ok(c.check && c.evidence, `${c.id} has check and evidence`);
    }
    // Every control id the applicability section names exists.
    const named = text.split('## Controls')[0].match(new RegExp(`${id}-[A-Z]+-[0-9]{2}`, 'g')) ?? [];
    for (const n of named) assert.ok(ids.includes(n), `${id} applicability names unknown control ${n}`);
  }
  assert.ok(compliance.knowledge('DPDP').controls.some((c) => c.id === 'DPDP-CONSENT-01'));
});

test('compliance-profile and compliance-plan schemas: fixtures valid, mistakes refused', () => {
  const profile = readFix('compliance-profile.json');
  const plan = readFix('compliance-plan.json');
  assert.deepEqual(validate('compliance-profile.schema.json', profile).errors, []);
  assert.deepEqual(validate('compliance-plan.schema.json', plan).errors, []);
  assert.equal(validate('compliance-profile.schema.json', { ...profile, audience: ['everyone'] }).valid, false);
  assert.equal(validate('compliance-profile.schema.json', { ...profile, extraFrameworks: ['SOC2'] }).valid, false, 'unknown framework id');
  assert.equal(validate('compliance-profile.schema.json', { ...profile, notes: 'x' }).valid, false, 'no extra keys');
  const { auth, ...noAuth } = profile;
  assert.ok(auth);
  assert.equal(validate('compliance-profile.schema.json', noAuth).valid, false);
  const bad = (mut) => { const p = clone(plan); mut(p); return validate('compliance-plan.schema.json', p).valid; };
  assert.equal(bad((p) => { p.frameworks[0].controls = []; }), false, 'an applying framework needs controls');
  assert.equal(bad((p) => { p.frameworks[0].applies = false; p.frameworks[0].controls = []; }), true, 'out of scope: no controls');
  assert.equal(bad((p) => { p.frameworks[0].id = 'SOC2'; }), false);
  assert.equal(bad((p) => { p.frameworks[0].controls[0].id = 'access-1'; }), false);
  assert.equal(bad((p) => { p.frameworks[0].controls[0].stage = 'deploy'; }), false);
  assert.equal(bad((p) => { delete p.questions; }), false);
});

test('review-findings: compliance-<id> reviewers with control and missing evidence; unknown reviewers refused', () => {
  const f = { phase: 'architecture', reviewer: 'compliance-dpdp', findings: [{ id: 'DPDP-F-001', severity: 'blocking', file: 'artifacts/architecture.json', summary: 's', control: 'DPDP-TRANSFER-01', missingEvidence: 'region of the email provider' }] };
  assert.deepEqual(validate('review-findings.schema.json', f).errors, []);
  assert.equal(validate('review-findings.schema.json', { ...f, reviewer: 'ux-reviewer' }).valid, true);
  assert.equal(validate('review-findings.schema.json', { ...f, reviewer: 'compliance-' }).valid, false);
  assert.equal(validate('review-findings.schema.json', { ...f, reviewer: 'compliance-dp-dp' }).valid, false);
  assert.equal(validate('review-findings.schema.json', { ...f, findings: [{ ...f.findings[0], control: 'consent' }] }).valid, false);
});

test('org config: compliance defaults, unknown ids and blockOn values are config errors', async (t) => {
  const dir = tmpProject(t);
  const eff = await resolveConfig({ projectRoot: dir });
  assert.deepEqual(eff.config.compliance, { frameworks: [], blockOn: ['blocking'] });
  write(path.join(dir, 'bad.yaml'), 'schemaVersion: 1\ncompliance: { frameworks: [ISO27001, SOC2] }\n');
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'bad.yaml') }), (err) => err instanceof ConfigError && /compliance\/frameworks/.test(err.message));
  write(path.join(dir, 'block.yaml'), 'schemaVersion: 1\ncompliance: { blockOn: [critical] }\n');
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'block.yaml') }), /blockOn/);
  write(path.join(dir, 'extra.yaml'), 'schemaVersion: 1\ncompliance: { frameworks: [DPDP], level: high }\n');
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'extra.yaml') }), /additional properties "level"/);
});

test('effective config: compliance.lock stops a project or brief from dropping a framework; without it arrays replace', async (t) => {
  const dir = tmpProject(t);
  write(path.join(dir, 'org.yaml'), ORG);
  write(path.join(dir, '.brief2app', 'project-config.yaml'), 'compliance: { frameworks: [ISO27001], blockOn: [blocking, major] }\n');
  const locked = await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'org.yaml'), briefPreferences: { compliance: { lock: false } } });
  assert.deepEqual(locked.config.compliance, { frameworks: ['ISO27001', 'DPDP'], blockOn: ['blocking'], lock: true });
  assert.ok(locked.config.locked.includes('compliance'));
  assert.deepEqual(locked.conflicts.map((c) => `${c.key}<-${c.attemptedBy}:${c.lockedBy}`).sort(),
    ['compliance.blockOn<-project:org:flag', 'compliance.frameworks<-project:org:flag', 'compliance.lock<-brief:org:flag']);
  assert.equal(locked.provenance['compliance.frameworks'], 'org:flag');

  write(path.join(dir, 'open.yaml'), 'schemaVersion: 1\ncompliance: { frameworks: [ISO27001, DPDP] }\n');
  const open = await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'open.yaml') });
  assert.deepEqual([open.config.compliance.frameworks, open.config.compliance.blockOn], [['ISO27001'], ['blocking', 'major']]);
  assert.equal(open.provenance['compliance.frameworks'], 'project');
  assert.deepEqual(open.conflicts, []);

  // An explicit `locked` entry works too, and a base config's lock holds for the file that extends it.
  write(path.join(dir, 'base.yaml'), ORG);
  write(path.join(dir, 'child.yaml'), 'schemaVersion: 1\nextends: base.yaml\ncompliance: { frameworks: [DPDP] }\n');
  const child = await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'child.yaml') });
  assert.deepEqual(child.config.compliance.frameworks, ['ISO27001', 'DPDP']);
  assert.ok(child.conflicts.some((c) => c.key === 'compliance.frameworks' && c.attemptedBy === 'org:flag'));
});

test('stepOrder adds the compliance step after intake only when there are frameworks to decide', () => {
  assert.deepEqual(stepOrder([]).slice(0, 2), ['intake', 'discovery']);
  assert.deepEqual(stepOrder([], { compliance: true }).slice(0, 3), ['intake', 'compliance', 'discovery']);
  assert.equal(stageOfStep('compliance'), 'intake');
});

test('frameworksFor merges org, brief and profile extras; checkPlan cross-checks decisions, control ids and NFRs', () => {
  assert.deepEqual(compliance.frameworksFor({ config: { compliance: { frameworks: ['ISO27001'] } }, brief: { compliance: { extraFrameworks: ['DPDP', 'ISO27001'] } }, profile: { extraFrameworks: ['DPDP'] } }),
    { org: ['ISO27001'], extra: ['DPDP'], all: ['ISO27001', 'DPDP'] });
  assert.deepEqual(compliance.frameworksFor({}), { org: [], extra: [], all: [] });
  const plan = readFix('compliance-plan.json');
  assert.deepEqual(compliance.checkPlan(plan, { config }), []);
  assert.deepEqual(compliance.applying(plan), [{ id: 'ISO27001', agent: 'compliance-iso27001' }, { id: 'DPDP', agent: 'compliance-dpdp' }]);
  const errs = (mut, opts = { config }) => { const p = clone(plan); mut(p); return compliance.checkPlan(p, opts).join('\n'); };
  assert.match(errs((p) => p.frameworks.pop()), /framework DPDP has no decision/);
  assert.match(errs(() => {}, { config: { compliance: { frameworks: ['ISO27001'] } } }), /DPDP is neither in compliance.frameworks nor in extraFrameworks/);
  assert.equal(errs(() => {}, { config: { compliance: { frameworks: ['ISO27001'] } }, profile: { extraFrameworks: ['DPDP'] } }), '');
  assert.match(errs((p) => p.frameworks.push(clone(p.frameworks[1]))), /DPDP is decided 2 times/);
  assert.match(errs((p) => { p.frameworks[0].controls[0].id = 'DPDP-NOTICE-01'; }), /DPDP-NOTICE-01 of ISO27001 must start with "ISO27001-"/);
  assert.match(errs((p) => { p.frameworks[1].controls[0].id = 'DPDP-COOKIES-01'; }), /DPDP-COOKIES-01 is not in defaults\/compliance\/DPDP.md/);
  assert.match(errs((p) => { p.frameworks[1].controls[1].id = 'DPDP-NOTICE-01'; }), /DPDP-NOTICE-01 is listed twice/);
  assert.match(errs((p) => { p.frameworks[1].prRouting.paths.push('(unclosed'); }), /not a valid regular expression/);
  assert.match(errs((p) => { p.requirements[0].controls = ['DPDP-CHILD-01']; }), /cites DPDP-CHILD-01, which is not an in-scope control of DPDP/);
  assert.match(errs((p) => { p.frameworks[1].applies = false; p.frameworks[1].controls = []; }), /requirements\[0\] is for DPDP, which does not apply/);
});

test('route: a framework reviews a PR when its paths or keywords match; out-of-scope frameworks never do', () => {
  const plan = readFix('compliance-plan.json');
  const r = compliance.route(plan, ['src/teams/teams.controller.ts', 'README.md'], '+ const x = 1');
  assert.deepEqual(r.agents, ['compliance-dpdp'], JSON.stringify(r));
  assert.match(r.reasons['compliance-dpdp'][0], /path src\/teams\/teams.controller.ts/);
  // ISO27001 has no prRouting: the default rule (auth, logging, storage, third parties, ...) decides.
  assert.deepEqual(compliance.route(plan, ['src/logger/index.ts'], '').agents, ['compliance-iso27001']);
  assert.deepEqual(compliance.route(plan, ['docs/intro.md'], '+ Contact us by EMAIL').agents.sort(), ['compliance-dpdp', 'compliance-iso27001']);
  assert.deepEqual(compliance.route(plan, ['docs/intro.md', 'src/pages/Home.tsx'], '+ <h1>Hello</h1>').agents, []);
  const out = clone(plan);
  out.frameworks[1].applies = false;
  assert.deepEqual(compliance.route(out, ['src/teams/a.ts'], '').agents, []);
  assert.deepEqual(compliance.route(null, ['src/auth/a.ts']).agents, []);
});

test('generated compliance-<id> profile: valid, renamed, quoted description, scope section before the generic body', (t) => {
  const root = tmpProject(t);
  const plan = readFix('compliance-plan.json');
  const profile = readFix('compliance-profile.json');
  const R = path.join(root, '.brief2app', 'runs', '20261226-000000-abcdef');
  const r = compliance.writeAgents({ projectRoot: root, runDir: R, plan, profile, config });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.written.map((f) => path.basename(f)), ['compliance-iso27001.md', 'compliance-dpdp.md']);
  const file = path.join(root, '.claude', 'agents', 'compliance-dpdp.md');
  const text = fs.readFileSync(file, 'utf8');
  const c = checkProfile(text, file, { plugin: false });
  assert.deepEqual(c.errors, []);
  const generic = checkProfile(fs.readFileSync(compliance.GENERIC_REVIEWER, 'utf8'), 'compliance-reviewer.md').profile;
  assert.deepEqual([c.profile.name, c.profile.x.role, c.profile.x.tier], ['compliance-dpdp', 'compliance-dpdp', 'review']);
  assert.deepEqual([c.profile.frontmatter.tools, c.profile.frontmatter.model], [generic.frontmatter.tools, generic.frontmatter.model]);
  assert.deepEqual(c.profile.x.outputs, generic.x.outputs);
  assert.match(text, /^description: "DPDP compliance reviewer for this app: /m);
  assert.ok(text.includes(compliance.GENERATED_MARKER));
  const section = text.indexOf('## Your framework and this app');
  assert.ok(section > 0 && section < text.indexOf('You are a Compliance Reviewer at brief2app'));
  for (const s of ['`DPDP`', 'Why it applies: Processes names and emails', R, '**DPDP-NOTICE-01** Notice (stage: requirements, build)',
    'Personal data: customer', 'Transactional email provider (task assignment emails, us, gets personal data)', 'team-tasks: TypeScript, NestJS',
    'Assumed (not confirmed by the human): marketing', '`(^|/)(auth|users|teams|invites|billing)/`', 'blocking']) {
    assert.ok(text.includes(s), s);
  }
  assert.ok(!text.includes('DPDP-CHILD-01'), 'only in-scope controls');
  assert.doesNotThrow(() => compliance.renderAgent({ framework: 'ISO27001', plan, profile, config, runDir: R }));
  assert.throws(() => compliance.renderAgent({ framework: 'DPDP', plan: { ...plan, frameworks: [{ ...plan.frameworks[1], applies: false }] }, profile, config, runDir: R }), /does not apply/);

  // A hand-written profile of that name is kept; a generated one whose framework no longer applies is removed.
  fs.writeFileSync(path.join(root, '.claude', 'agents', 'compliance-iso27001.md'), fs.readFileSync(compliance.GENERIC_REVIEWER, 'utf8').replace(/compliance-reviewer/g, 'compliance-iso27001'));
  const out = clone(plan);
  out.frameworks[1].applies = false;
  out.frameworks[1].controls = [];
  const again = compliance.writeAgents({ projectRoot: root, runDir: R, plan: out, profile, config });
  assert.deepEqual([again.written, again.kept.map((f) => path.basename(f)), again.removed.map((f) => path.basename(f))], [[], ['compliance-iso27001.md'], ['compliance-dpdp.md']]);
  assert.equal(fs.existsSync(file), false);
});

test('compliance-officer and compliance-reviewer: valid review-tier profiles; the reviewer is read-only on code', () => {
  for (const [file, role, schema] of [['agents/review/compliance-officer.md', 'compliance-officer', 'compliance-plan.schema.json'], ['agents/review/compliance-reviewer.md', 'compliance-reviewer', 'review-findings.schema.json']]) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const r = checkProfile(text, file);
    assert.deepEqual(r.errors, [], file);
    assert.deepEqual([r.profile.x.role, r.profile.x.tier, r.profile.frontmatter.model], [role, 'review', 'opus']);
    assert.ok(r.profile.x.outputs.some((o) => o.schema === schema), file);
    assert.match(text, /not legal advice|not law/i, file);
    assert.match(text, /## Contract[\s\S]*```json\n\{"status": "done"/, file);
  }
  const tools = checkProfile(fs.readFileSync(path.join(ROOT, 'agents/review/compliance-reviewer.md'), 'utf8'), 'x').profile.frontmatter.tools.split(',').map((s) => s.trim());
  assert.ok(!tools.includes('Edit') && !tools.includes('Bash'), tools.join());
});

// ---------------------------------------------------------------- CLI

function start(t, { org = ORG, brief } = {}) {
  const root = tmpProject(t);
  if (org) write(path.join(root, '.brief2app', 'org-config.yaml'), org);
  const briefFile = brief ? write(path.join(root, 'brief.md'), brief) : path.join(FIX, 'brief.md');
  const r = cli(root, ['init-run', '--brief', briefFile]);
  assert.equal(r.code, 0, r.stderr);
  const runId = r.json.runId;
  const R = path.join(root, '.brief2app', 'runs', runId);
  return { root, runId, R, next: r.json.next, b2a: (...a) => cli(root, a) };
}
const cp = (R, name) => fs.copyFileSync(path.join(FIX, 'valid', name), path.join(R, 'artifacts', name));
const art = (R, rel) => path.join(R, 'artifacts', rel);
const findings = (agent, phase, severity) => JSON.stringify({ phase, reviewer: agent, findings: severity ? [{ id: 'F-001', severity, file: 'src/a.ts', summary: 's', control: agent === 'compliance-dpdp' ? 'DPDP-NOTICE-01' : 'ISO27001-LOG-01' }] : [] });

test('CLI: a run with org frameworks gets the compliance step; brief frontmatter answers are kept', (t) => {
  const brief = '---\ncompliance:\n  audience: [internal]\n  personalData: [employee]\n  extraFrameworks: [DPDP]\n---\n# Leave tracker\n\nAn internal leave tracker for staff with manager approval and HR reports.\n';
  const a = start(t, { org: 'schemaVersion: 1\ncompliance: { frameworks: [ISO27001] }\n', brief });
  assert.equal(a.next, 'compliance');
  const b = JSON.parse(fs.readFileSync(art(a.R, 'brief.json'), 'utf8'));
  assert.deepEqual(b.compliance, { audience: ['internal'], personalData: ['employee'], extraFrameworks: ['DPDP'] });
  assert.equal(a.b2a('step', a.runId, 'compliance', 'running').code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.R, 'run-state.json'), 'utf8')).stage, 'intake');
  const check = a.b2a('compliance', 'check', a.runId);
  assert.equal(check.code, 1);
  assert.deepEqual(check.json.frameworks, ['ISO27001', 'DPDP']);
  assert.match(check.json.errors.join(), /compliance-profile.json missing.*compliance-plan.json missing/);
});

test('CLI: brief compliance answers are schema-checked; no frameworks means no step and nothing to check', (t) => {
  const root = tmpProject(t);
  write(path.join(root, 'b.md'), '---\ncompliance: { audience: [aliens] }\n---\n# X\n\nA brief long enough to pass the schema length check.\n');
  const r = cli(root, ['init-run', '--brief', path.join(root, 'b.md')]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /compliance\/audience/);
  const ctx = start(t, { org: null });
  assert.equal(ctx.next, 'discovery');
  const check = ctx.b2a('compliance', 'check', ctx.runId);
  assert.deepEqual([check.code, check.json.valid, check.json.applying], [0, true, []]);
  assert.equal(ctx.b2a('compliance', 'bogus', ctx.runId).code, 64);
});

test('CLI: compliance check and agents; G2 needs the profile, plan, agents, NFRs and a clean architecture review', (t) => {
  const ctx = start(t);
  const { runId, R, b2a } = ctx;
  cp(R, 'compliance-profile.json');
  cp(R, 'compliance-plan.json');
  for (const n of ['compliance-profile', 'compliance-plan']) {
    const rec = b2a('record-artifact', runId, n, `artifacts/${n}.json`, '--schema', `${n}.schema.json`, '--depends-on', 'brief,effective-config');
    assert.equal(rec.code, 0, rec.stderr);
  }
  const check = b2a('compliance', 'check', runId);
  assert.equal(check.code, 0, check.stdout);
  assert.deepEqual(check.json.applying.map((a) => a.agent), ['compliance-iso27001', 'compliance-dpdp']);
  assert.deepEqual(check.json.blockOn, ['blocking']);

  // To G2: the PM added one of the plan's NFRs (DPDP) before G1.
  for (const n of ['gap-report.json', 'architecture.json', 'plan.json']) cp(R, n);
  const req = readFix('requirements.json');
  req.requirements.push({ id: 'NFR-010', title: 'Privacy notice at sign-up', type: 'compliance', priority: 'should', acceptance: ['notice before account creation'], origin: 'compliance:DPDP' });
  fs.writeFileSync(art(R, 'requirements.json'), JSON.stringify(req));
  assert.equal(b2a('gaps', 'normalize', runId).code, 0);
  assert.equal(b2a('gate', runId, 'G1').json.ready, true);
  assert.equal(b2a('gaps', 'apply', runId, '--accept', 'GAP-001,GAP-002', '--reject', 'GAP-003').code, 0);
  assert.equal(b2a('approve', runId, '--gate', 'G1').code, 0);
  b2a('record-artifact', runId, 'architecture', 'artifacts/architecture.json', '--depends-on', 'requirements');
  assert.equal(b2a('plan', 'render', runId).code, 0);

  const g2 = () => b2a('gate', runId, 'G2').json;
  let errors = g2().errors.join('\n');
  assert.match(errors, /compliance agent compliance-iso27001 not found/);
  assert.match(errors, /requirements.json has no requirement with origin compliance:ISO27001/);
  assert.doesNotMatch(errors, /origin compliance:DPDP/);
  assert.match(errors, /compliance-dpdp findings missing for architecture \(review-findings-compliance-dpdp-architecture.json\)/);

  const agents = b2a('compliance', 'agents', runId);
  assert.equal(agents.code, 0, agents.stdout);
  assert.equal(agents.json.written.length, 2);
  const pv = b2a('profiles', 'validate');
  assert.equal(pv.json.valid, true, JSON.stringify(pv.json));
  assert.ok(b2a('profiles', 'list').json.profiles.some((p) => p.name === 'compliance-dpdp' && p.origin === 'project'));

  const plan = readFix('compliance-plan.json');
  plan.requirements = plan.requirements.filter((r) => r.framework === 'DPDP');
  fs.writeFileSync(art(R, 'compliance-plan.json'), JSON.stringify(plan));
  write(art(R, 'review-findings-compliance-iso27001-architecture.json'), findings('compliance-iso27001', 'architecture'));
  write(art(R, 'review-findings-compliance-dpdp-architecture.json'), findings('compliance-dpdp', 'architecture', 'blocking'));
  assert.deepEqual(g2().errors, ['compliance-dpdp has 1 finding(s) with a blocking severity (blocking) for architecture (review-findings-compliance-dpdp-architecture.json)']);
  write(art(R, 'review-findings-compliance-dpdp-architecture.json'), findings('compliance-iso27001', 'architecture'));
  assert.match(g2().errors.join(), /reviewer must be "compliance-dpdp"/);
  write(art(R, 'review-findings-compliance-dpdp-architecture.json'), '{');
  assert.match(g2().errors.join(), /not valid JSON/);
  write(art(R, 'review-findings-compliance-dpdp-architecture.json'), findings('compliance-dpdp', 'architecture', 'major'));
  assert.equal(g2().ready, true, JSON.stringify(g2()));

  // The plan must still decide every org framework.
  fs.writeFileSync(art(R, 'compliance-plan.json'), JSON.stringify({ ...plan, frameworks: [plan.frameworks[0]] }));
  assert.match(g2().errors.join(), /framework DPDP has no decision/);
  fs.rmSync(art(R, 'compliance-plan.json'));
  assert.match(g2().errors.join(), /compliance-plan.json missing \(compliance.frameworks: ISO27001, DPDP\)/);
  fs.writeFileSync(art(R, 'compliance-plan.json'), JSON.stringify(plan));
  assert.equal(b2a('approve', runId, '--gate', 'G2').code, 0);

  // G3: blocking compliance findings block; a phase review round needs every applying agent's file.
  const P = art(R, 'phase-P1');
  write(path.join(P, 'phase-report.md'), '# P1');
  for (const r of ['code-reviewer', 'security-reviewer']) write(path.join(P, `review-findings-${r}.json`), JSON.stringify({ findings: [] }));
  write(path.join(P, 'qa-report.json'), JSON.stringify({ phase: 'P1', passed: true, checks: [{ name: 'test', command: 'npm test', passed: true }], exitCriteria: [{ criterion: 'works', met: true }] }));
  const g3 = () => b2a('gate', runId, 'G3', '--phase', 'P1').json;
  assert.equal(g3().ready, true, 'no phase review round and no PR-mode files yet');
  write(path.join(P, 'review-findings-compliance-dpdp-T2.json'), findings('compliance-dpdp', 'P1', 'blocking'));
  assert.match(g3().errors.join(), /compliance-dpdp has 1 finding\(s\) .* \(review-findings-compliance-dpdp-T2.json\)/);
  write(path.join(R, 'artifacts', 'pr-tracker.json'), JSON.stringify({ prs: { 'o/r#2': { taskId: 'T2', state: 'closed' } } }));
  assert.equal(g3().ready, true, 'a dropped task no longer counts');
  write(path.join(P, 'review-findings-compliance-dpdp-T3.json'), findings('compliance-dpdp', 'P1', 'major'));
  assert.equal(g3().ready, true);

  const git = (...a) => { const r = spawnSync('git', ['-C', ctx.root, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't');
  write(path.join(ctx.root, 'README.md'), 'x'); git('add', 'README.md'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'b2a/x/phase-P1');
  write(path.join(ctx.root, 'src/teams/invite.ts'), 'export const invite = 1;\n'); git('add', 'src'); git('commit', '-qm', 'invite');
  write(path.join(P, 'review-findings-compliance-iso27001.json'), findings('compliance-iso27001', 'P1', 'blocking'));
  const scope = b2a('review-scope', runId, '--phase', 'P1', '--base', 'main', '--branch', 'b2a/x/phase-P1');
  assert.deepEqual(scope.json.complianceAgents, ['compliance-iso27001', 'compliance-dpdp']);
  assert.equal(fs.existsSync(path.join(P, 'review-findings-compliance-iso27001.json')), false, 'review-scope clears last round');
  const missing = g3().errors.join('\n');
  assert.match(missing, /compliance-iso27001 findings missing for P1/);
  assert.match(missing, /compliance-dpdp findings missing for P1/);
  write(path.join(P, 'review-findings-compliance-iso27001.json'), findings('compliance-iso27001', 'P1'));
  write(path.join(P, 'review-findings-compliance-dpdp.json'), findings('compliance-dpdp', 'P1', 'minor'));
  assert.equal(g3().ready, true, JSON.stringify(g3()));

  // blockOn from the org config: major findings block too.
  const effFile = path.join(R, 'effective-config.json');
  const eff = JSON.parse(fs.readFileSync(effFile, 'utf8'));
  eff.config.compliance.blockOn = ['blocking', 'major'];
  fs.writeFileSync(effFile, JSON.stringify(eff));
  assert.match(g3().errors.join(), /compliance-dpdp has 1 finding\(s\) with a blocking severity \(blocking, major\) for P1 \(review-findings-compliance-dpdp-T3.json\)/);

  // route: which compliance agents review a PR's diff.
  const route = b2a('compliance', 'route', runId, '--base', 'main', '--branch', 'b2a/x/phase-P1');
  assert.equal(route.code, 0, route.stderr);
  assert.deepEqual(route.json.agents, ['compliance-dpdp'], JSON.stringify(route.json));
  assert.equal(b2a('compliance', 'route', runId, '--base', 'main').code, 64);

  // G4: one evidence file per applying framework.
  const g4 = b2a('gate', runId, 'G4').json.errors.join('\n');
  assert.match(g4, /compliance-evidence-iso27001.md missing or empty/);
  assert.match(g4, /compliance-evidence-dpdp.md missing or empty/);
  write(art(R, 'compliance-evidence-iso27001.md'), '# ISO27001 evidence\n');
  write(art(R, 'compliance-evidence-dpdp.md'), '# DPDP evidence\n');
  assert.doesNotMatch(b2a('gate', runId, 'G4').json.errors.join('\n'), /compliance-evidence/);
});

test('gateErrors: nothing to check without frameworks, or for G1 and G5', (t) => {
  const dir = tmpProject(t);
  assert.deepEqual(compliance.gateErrors(dir, 'G2', { config: {} }), []);
  assert.deepEqual(compliance.gateErrors(dir, 'G1', { config }), []);
  assert.match(compliance.gateErrors(dir, 'G4', { config }).join(), /compliance-plan.json missing or invalid/);
  write(path.join(dir, 'artifacts', 'compliance-profile.json'), '{');
  assert.match(compliance.gateErrors(dir, 'G2', { config }).join(), /compliance-profile.json: not valid JSON/);
});
