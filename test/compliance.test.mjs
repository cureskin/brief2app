// Compliance: framework catalogue, shared control library, appliesWhen scope, domain agents, routing, derived evidence and gates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpProject, cli, FIX, ROOT, write, readFix } from './helpers.mjs';
import { validate } from '../lib/util/validate.mjs';
import { checkProfile } from '../lib/core/profiles/catalog.mjs';
import { resolveConfig, ConfigError } from '../lib/core/config/resolve.mjs';
import { stepOrder, stageOfStep } from '../lib/core/run/state.mjs';
import * as compliance from '../lib/core/compliance/compliance.mjs';

const ORG = 'schemaVersion: 1\ncompliance: { frameworks: [ISO27001, DPDP], lock: true }\n';
const config = { compliance: { frameworks: ['ISO27001', 'DPDP'], blockOn: ['blocking'] } };
const clone = (v) => JSON.parse(JSON.stringify(v));

const PROFILE = () => readFix('compliance-profile.json');
const PLAN = () => readFix('compliance-plan.json');
// An internal tool: staff only, employee data, no payments, uploads, AI or third parties.
const INTERNAL = () => ({
  ...PROFILE(), summary: 'Internal leave tracker for staff.', audience: ['internal'], personalData: ['employee'], dataSubjectLocations: ['IN'],
  storage: { regions: ['asia-south1'], thirdParties: [] },
  features: { payments: false, ai: false, fileUploads: false, publicSignup: false, multiTenant: false, mobileApp: false, dataSharing: false, crossBorder: false },
  inferred: [],
});

test('catalogue: the schema enum equals the framework files; it covers security, privacy and sector frameworks', () => {
  const files = fs.readdirSync(compliance.FRAMEWORKS_DIR).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, '')).sort();
  assert.deepEqual([...compliance.frameworkIds()].sort(), files);
  const lib = compliance.library({ fresh: true });
  const byCategory = (c) => [...lib.frameworks.values()].filter((f) => f.category === c).map((f) => f.id);
  for (const id of ['ISO27001', 'SOC2', 'NIST-800-53', 'CIS-Controls', 'OWASP-ASVS', 'FedRAMP', 'NIS2', 'DORA']) assert.ok(byCategory('security').includes(id), id);
  for (const id of ['DPDP', 'GDPR', 'UK-GDPR', 'CCPA-CPRA', 'LGPD', 'PIPEDA', 'PDPA-SG', 'APP-AU', 'POPIA', 'PIPL', 'APPI', 'ISO27701']) assert.ok(byCategory('privacy').includes(id), id);
  for (const id of ['HIPAA', 'HITRUST', 'PCI-DSS', 'GLBA', 'FERPA', 'COPPA', 'EU-AI-Act', 'ISO42001']) assert.ok(byCategory('sector').includes(id), id);
  assert.ok(files.length >= 35, `${files.length} frameworks`);
  // No framework is the default: the org config chooses.
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'defaults', 'org-config.default.yaml'), 'utf8'), /ISO27001|DPDP/);
});

test('control library: unique ids, every mapped framework exists, every framework lists exactly the controls that map to it', () => {
  assert.deepEqual(compliance.libraryErrors(), []);
  const lib = compliance.library();
  const ids = [...lib.controls.keys()];
  assert.equal(new Set(ids).size, ids.length);
  const enumIds = compliance.frameworkIds();
  for (const c of lib.controls.values()) {
    for (const m of c.maps) assert.ok(enumIds.includes(m.framework), `${c.id} maps to ${m.framework}`);
    assert.ok(c.when, `${c.id} has an Applies when condition`);
  }
  for (const f of lib.frameworks.values()) {
    for (const id of [...f.common, ...f.unique]) assert.ok(lib.controls.has(id), `${f.id} needs ${id}`);
    assert.match(fs.readFileSync(f.file, 'utf8'), /Not legal or certification advice/, f.id);
  }
  // Shared controls are written once: one id carries clauses of many frameworks.
  const logging = lib.controls.get('LOG-EVENTS-01');
  for (const f of ['ISO27001', 'SOC2', 'NIST-800-53', 'PCI-DSS', 'HIPAA', 'DPDP']) assert.ok(logging.maps.some((m) => m.framework === f), f);
  assert.deepEqual(lib.controls.get('LOG-EVENTS-01').maps.find((m) => m.framework === 'ISO27001'), { framework: 'ISO27001', clause: 'A.8.15', verify: false });
  assert.ok([...lib.controls.values()].some((c) => c.maps.some((m) => m.verify)), 'uncertain mappings are marked verify');
  assert.deepEqual(lib.frameworks.get('PCI-DSS').unique, ['PCI-SAD-01', 'PCI-SCOPE-01', 'PCI-SCRIPTS-01']);
});

test('libraryErrors reports duplicate ids, unknown frameworks, bad conditions and unlisted mappings', () => {
  const lib = compliance.library();
  const controls = new Map(lib.controls);
  const c = controls.get('LOG-EVENTS-01');
  controls.set('LOG-EVENTS-01', { ...c, domain: 'misc', stages: ['deploy'], when: 'features.blockchain', maps: [...c.maps, { framework: 'SOC3', clause: 'x', verify: false }, { framework: 'GDPR', clause: '', verify: false }, { framework: 'SOC2', clause: 'P6.2?', verify: true }] });
  controls.set('PCI-SAD-01', { ...controls.get('PCI-SAD-01'), maps: [{ framework: 'ISO27001', clause: 'A.8.24', verify: false }] });
  controls.set('bad-id', { ...c, id: 'bad-id', check: '', maps: [] });
  const frameworks = new Map(lib.frameworks);
  frameworks.set('GDPR', { ...frameworks.get('GDPR'), category: 'law', applicability: [], common: ['APPSEC-BILLING-01'] });
  frameworks.delete('HIPAA');
  const errs = compliance.libraryErrors({ controls, frameworks, errors: ['control X is defined twice'] }).join('\n');
  for (const re of [/defined twice/, /HIPAA is in the schema enum but has no frameworks\/HIPAA.md/, /GDPR: category/, /GDPR: no applicability/, /GDPR: lists APPSEC-BILLING-01, which does not map to it/,
    /GDPR: common control PRIV-NOTICE-01 maps to it but is not listed/, /unknown domain misc/, /stages must be/, /unknown fact "features.blockchain"/, /maps to unknown framework SOC3/,
    /GDPR mapping has no clause/, /SOC2 clause "P6.2\?": mark an uncertain mapping/, /PCI-SAD-01 .*: a unique control maps only to its own framework/, /bad-id .*: id must match/, /bad-id .*: missing check/, /bad-id .*: no framework mapping/]) assert.match(errs, re);
});

test('appliesWhen: plain-code conditions with reasons in words', () => {
  const p = INTERNAL();
  assert.deepEqual(compliance.evaluate('always', p), { applies: true });
  assert.deepEqual(compliance.evaluate('personal', p), { applies: true });
  assert.deepEqual(compliance.evaluate('features.payments', p), { applies: false, reason: 'applies only when the app takes payments or does billing; the app takes no payments and does no billing' });
  assert.match(compliance.evaluate('personal and external', p).reason, /^applies only when the app processes personal data and people outside the org use it; only internal staff use it$/);
  assert.equal(compliance.evaluate('personal and external', PROFILE()).applies, true);
  assert.equal(compliance.evaluate('audience in [public, customers]', p).applies, false);
  assert.match(compliance.evaluate('audience in [public, customers]', p).reason, /audience is one of public, customers; audience is internal/);
  assert.equal(compliance.evaluate('personalData in [employee]', p).applies, true);
  assert.equal(compliance.evaluate('not features.ai', p).applies, true);
  assert.match(compliance.evaluate('not personal', p).reason, /not \(the app processes personal data\); the app processes personal data holds/);
  assert.equal(compliance.evaluate('(features.ai or features.payments) and personal', { ...p, features: { ...p.features, ai: true } }).applies, true);
  assert.match(compliance.evaluate('(features.ai or features.payments) and personal', p).reason, /\(the app has AI features or the app takes payments or does billing\) and the app processes personal data; the app has no AI features, the app takes no payments/);
  assert.match(compliance.evaluate('sensitiveCategories in [health]', p).reason, /sensitiveCategories is empty/);
  for (const [bad, re] of [['', /empty/], ['features.blockchain', /unknown fact/], ['personal and', /ends early/], ['personal )', /unexpected "\)"/], ['(personal', /ends early/],
    ['summary in [x]', /needs one of/], ['audience in public', /expected "\["/], ['personal & external', /unexpected characters/], ['and personal', /unexpected "and"/]]) {
    assert.throws(() => compliance.parseCondition(bad), re, bad);
  }
  assert.equal(compliance.factsOf(p)['features.payments'], false);
  assert.equal(compliance.factsOf(PROFILE()).thirdParties, true);
});

test('scope: one owner agent per control, deduplicated across frameworks; exclusions stay visible with reasons', () => {
  const scope = compliance.computeScope({ plan: PLAN(), profile: PROFILE() });
  const ids = scope.controls.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, 'each control once');
  for (const c of scope.controls) assert.equal(c.agent, `compliance-${c.domain}`);
  // A control both frameworks need is listed once with both frameworks' clauses.
  const log = scope.controls.find((c) => c.id === 'LOG-EVENTS-01');
  assert.deepEqual(log.clauses.map((m) => `${m.framework} ${m.clause}`), ['DPDP s8(5)', 'ISO27001 A.8.15']);
  assert.equal(scope.controls.some((c) => c.clauses.some((m) => !['ISO27001', 'DPDP'].includes(m.framework))), false, 'only applying frameworks');
  assert.ok(!ids.includes('PCI-SAD-01') && !ids.includes('DATA-FIPS-01'), 'controls of other frameworks are out of scope');
  assert.deepEqual(scope.agents, ['compliance-privacy', 'compliance-appsec', 'compliance-identity', 'compliance-logging', 'compliance-data', 'compliance-ops', 'compliance-thirdparty']);
  const sdf = scope.controls.find((c) => c.id === 'DPDP-SDF-01');
  assert.deepEqual([sdf.applicable, sdf.excludedBy], [false, 'officer']);
  const list = compliance.excludedList(scope);
  assert.deepEqual(list[0], { id: 'DPDP-SDF-01', title: 'Significant Data Fiduciary duties', domain: 'privacy', by: 'officer', reason: PLAN().exclusions[0].reason, confirm: true });
  assert.ok(list.slice(1).every((e) => e.by === 'condition' && !e.confirm && e.reason.startsWith('applies only when')));
  assert.ok(list.some((e) => e.id === 'APPSEC-UPLOAD-01'));
  assert.deepEqual(scope.inferred, PROFILE().inferred);
  assert.equal(scope.facts['features.payments'], true);
});

test('an internal app with no payments gets no billing or payment controls; its evidence lists them as not applicable with the reason', (t) => {
  const plan = { ...PLAN(), frameworks: [...PLAN().frameworks, { id: 'PCI-DSS', applies: true, reason: 'The org lists PCI-DSS.', source: 'org' }], exclusions: [], requirements: [] };
  const scope = compliance.computeScope({ plan, profile: INTERNAL() });
  const payment = ['APPSEC-BILLING-01', 'PCI-SAD-01', 'PCI-SCOPE-01', 'PCI-SCRIPTS-01'];
  for (const id of payment) {
    const c = scope.controls.find((x) => x.id === id);
    assert.deepEqual([c.applicable, c.excludedBy], [false, 'condition'], id);
    assert.equal(c.reason, 'applies only when the app takes payments or does billing; the app takes no payments and does no billing');
  }
  assert.ok(!scope.agents.includes('compliance-sector'), 'no sector agent: all its controls are payment controls');
  for (const id of ['IAM-SIGNUP-01', 'IAM-TENANT-01', 'PRIV-CONSENT-01', 'VEND-SUPPLIER-01']) assert.equal(scope.controls.find((c) => c.id === id).applicable, false, id);
  const dir = tmpProject(t);
  const root = path.join(dir, 'gen');
  const r = compliance.writeAgents({ projectRoot: root, runDir: dir, scope, plan, profile: INTERNAL(), config });
  assert.deepEqual(r.errors, []);
  for (const f of r.written) {
    const yours = fs.readFileSync(f, 'utf8').split('### Not applicable in your domain')[0];
    for (const id of payment) assert.ok(!yours.includes(`**${id}**`), `${path.basename(f)} is not given ${id}`);
  }
  const ev = compliance.renderEvidence({ framework: 'PCI-DSS', scope, results: new Map() });
  const soa = ev.split('## Statement of applicability: not applicable')[1];
  assert.match(soa, /\| PCI-SAD-01 No sensitive authentication data after authorisation \| 3\.3\.1 \| Not applicable: applies only when the app takes payments or does billing; the app takes no payments and does no billing \|/);
  assert.ok(!ev.split('## Statement of applicability')[0].includes('PCI-SAD-01'));
  assert.match(compliance.renderEvidence({ framework: 'ISO27001', scope, results: new Map() }).split('## Statement of applicability')[1], /APPSEC-BILLING-01 Billing and payment integrity \| A\.8\.26 \| Not applicable: applies only when the app takes payments/);
});

test('re-evaluation: billing added later makes the billing controls applicable and hands them to their domain agents', () => {
  const plan = { ...PLAN(), frameworks: [...PLAN().frameworks, { id: 'PCI-DSS', applies: true, reason: 'The org lists PCI-DSS.', source: 'org' }], exclusions: [], requirements: [] };
  const before = compliance.computeScope({ plan, profile: INTERNAL() });
  const p = INTERNAL();
  p.features.payments = true;
  p.inferred = [{ fact: 'features.payments', reason: 'billing page added to the brief' }];
  const after = compliance.computeScope({ plan, profile: p });
  const diff = compliance.scopeDiff(before, after);
  assert.deepEqual(diff.newlyApplicable, [{ id: 'APPSEC-BILLING-01', agent: 'compliance-appsec' }, { id: 'PCI-SAD-01', agent: 'compliance-sector' }, { id: 'PCI-SCOPE-01', agent: 'compliance-sector' }, { id: 'PCI-SCRIPTS-01', agent: 'compliance-sector' }]);
  assert.deepEqual(diff.agentsAdded, ['compliance-sector']);
  assert.deepEqual(compliance.scopeDiff(after, before).noLongerApplicable.map((c) => c.id).sort(), diff.newlyApplicable.map((c) => c.id).sort());
  assert.deepEqual(compliance.scopeDiff(null, before).agentsAdded, before.agents);
  const dropped = compliance.scopeDiff(after, compliance.computeScope({ plan: { ...plan, frameworks: plan.frameworks.slice(0, 2) }, profile: p }));
  assert.ok(dropped.noLongerApplicable.some((c) => c.id === 'PCI-SAD-01' && c.reason === 'no applying framework needs it'));
});

test('evidence: rendered per framework from per-control results and the mapping; results are checked', (t) => {
  const plan = PLAN();
  const scope = compliance.computeScope({ plan, profile: PROFILE() });
  const dir = tmpProject(t);
  const logging = scope.controls.filter((c) => c.agent === 'compliance-logging' && c.applicable).map((c) => c.id);
  assert.deepEqual(logging, ['LOG-EVENTS-01', 'LOG-PROTECT-01', 'LOG-MONITOR-01']);
  write(path.join(dir, 'artifacts', 'compliance-results-logging.json'), JSON.stringify(readFix('compliance-results.json')));
  let r = compliance.readResults(dir, scope);
  assert.match(r.errors.join('\n'), /LOG-MONITOR-01 is not met/);
  assert.match(r.errors.join('\n'), /compliance-results-privacy.json missing \(compliance-privacy writes it in release mode\)/);
  const iso = compliance.renderEvidence({ framework: 'ISO27001', scope, results: r.byId });
  const dpdp = compliance.renderEvidence({ framework: 'DPDP', scope, results: r.byId });
  assert.match(iso, /^# ISO27001 evidence: ISO\/IEC 27001:2022/);
  assert.ok(iso.includes(compliance.EVIDENCE_MARKER));
  // One check, two frameworks: the same result appears under each framework's own clause.
  assert.match(iso, /\| LOG-EVENTS-01 Security event logging \| A\.8\.15 \| Met \| https:\/\/example\.com\/org\/team-tasks\/pull\/12; src\/audit\/log\.test\.ts \| compliance-logging \|/);
  assert.match(dpdp, /\| LOG-EVENTS-01 Security event logging \| s8\(5\) \| Met \|/);
  assert.match(dpdp, /LOG-PROTECT-01 .* \| Rules r6 \(verify\) \| Risk accepted \| Log retention is 90 days/);
  assert.match(dpdp, /\| DPDP-SDF-01 Significant Data Fiduciary duties \| s10 \| Not applicable: The org has not been notified .* \(compliance officer, confirmed by the human\) \|/);
  // Not met first, then not assessed, then risk accepted and met.
  const rows = iso.split('## Applicable controls')[1].split('## Statement')[0].split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Control'));
  assert.match(rows[0], /LOG-MONITOR-01 .* \| Not met \|/);
  assert.match(rows.at(-1), /LOG-EVENTS-01 .* \| Met \|/);
  assert.match(iso, /Applicable controls: \d+ \(1 met, 1 risk accepted, 1 not met, \d+ not assessed\)/);
  assert.equal(compliance.renderEvidence({ framework: 'ISO27001', scope, results: r.byId }), iso, 'deterministic');

  const res = (agent, controls) => JSON.stringify({ version: 1, reviewer: agent, controls });
  write(path.join(dir, 'artifacts', 'compliance-results-logging.json'), res('compliance-logging', [{ id: 'LOG-EVENTS-01', status: 'met', evidence: ['x'] }, { id: 'LOG-EVENTS-01', status: 'met', evidence: ['x'] }, { id: 'APPSEC-CODE-01', status: 'met', evidence: ['x'] }]));
  write(path.join(dir, 'artifacts', 'compliance-results-privacy.json'), res('compliance-appsec', []));
  write(path.join(dir, 'artifacts', 'compliance-results-appsec.json'), '{');
  write(path.join(dir, 'artifacts', 'compliance-results-identity.json'), res('compliance-identity', [{ id: 'IAM-AUTHZ-01', status: 'met', evidence: [] }]));
  r = compliance.readResults(dir, scope);
  for (const re of [/LOG-EVENTS-01 is listed twice/, /APPSEC-CODE-01 is not an applicable control of compliance-logging/, /no result for LOG-PROTECT-01/, /compliance-results-privacy.json: reviewer must be "compliance-privacy"/,
    /compliance-results-appsec.json: not valid JSON/, /compliance-results-identity.json: .*minItems|compliance-results-identity.json: .*fewer than 1/]) assert.match(r.errors.join('\n'), re);
  assert.deepEqual(validate('compliance-results.schema.json', { version: 1, reviewer: 'compliance-data', controls: [{ id: 'DATA-ENCRYPT-01', status: 'not-met', evidence: [] }] }).valid, false, 'not-met needs notes');
});

test('compliance-profile and compliance-plan schemas: fixtures valid, mistakes refused', () => {
  const profile = PROFILE();
  const plan = PLAN();
  assert.deepEqual(validate('compliance-profile.schema.json', profile).errors, []);
  assert.deepEqual(validate('compliance-plan.schema.json', plan).errors, []);
  assert.deepEqual(validate('compliance-results.schema.json', readFix('compliance-results.json')).errors, []);
  assert.equal(validate('compliance-profile.schema.json', { ...profile, audience: ['everyone'] }).valid, false);
  assert.equal(validate('compliance-profile.schema.json', { ...profile, extraFrameworks: ['SOC3'] }).valid, false, 'unknown framework id');
  assert.equal(validate('compliance-profile.schema.json', { ...profile, extraFrameworks: ['GDPR', 'HIPAA'] }).valid, true, 'catalogue ids');
  assert.equal(validate('compliance-profile.schema.json', { ...profile, notes: 'x' }).valid, false, 'no extra keys');
  const { auth, features, ...rest } = profile;
  assert.ok(auth && features);
  assert.equal(validate('compliance-profile.schema.json', { ...rest, auth }).valid, false, 'features are required');
  assert.equal(validate('compliance-profile.schema.json', { ...rest, auth, features: { payments: true } }).valid, false, 'every feature fact is answered');
  const bad = (mut) => { const p = clone(plan); mut(p); return validate('compliance-plan.schema.json', p).valid; };
  assert.equal(bad((p) => { p.frameworks[0].id = 'SOC3'; }), false);
  assert.equal(bad((p) => { p.frameworks[0].controls = []; }), false, 'controls are derived, not listed');
  assert.equal(bad((p) => { p.exclusions[0].control = 'sdf'; }), false);
  assert.equal(bad((p) => { p.exclusions[0].reason = 'no'; }), false, 'an exclusion needs a written reason');
  assert.equal(bad((p) => { p.routing.billing = { paths: [] }; }), false, 'routing keys are domains');
  assert.equal(bad((p) => { p.requirements[0].controls = []; }), false);
  assert.equal(bad((p) => { delete p.questions; }), false);
});

test('review-findings: compliance-<domain> reviewers with control, clauses and missing evidence; unknown reviewers refused', () => {
  const f = { phase: 'architecture', reviewer: 'compliance-privacy', findings: [{ id: 'PRIVACY-F-001', severity: 'blocking', file: 'artifacts/architecture.json', summary: 's', control: 'PRIV-TRANSFER-01', clauses: ['DPDP s16', 'GDPR Art.44'], missingEvidence: 'region of the email provider' }] };
  assert.deepEqual(validate('review-findings.schema.json', f).errors, []);
  assert.equal(validate('review-findings.schema.json', { ...f, reviewer: 'ux-reviewer' }).valid, true);
  assert.equal(validate('review-findings.schema.json', { ...f, reviewer: 'compliance-' }).valid, false);
  assert.equal(validate('review-findings.schema.json', { ...f, reviewer: 'compliance-pri-vacy' }).valid, false);
  assert.equal(validate('review-findings.schema.json', { ...f, findings: [{ ...f.findings[0], control: 'consent' }] }).valid, false);
});

test('org config: compliance defaults, unknown ids and blockOn values are config errors', async (t) => {
  const dir = tmpProject(t);
  const eff = await resolveConfig({ projectRoot: dir });
  assert.deepEqual(eff.config.compliance, { frameworks: [], blockOn: ['blocking'], scf: { release: '2026.4' } });
  write(path.join(dir, 'bad.yaml'), 'schemaVersion: 1\ncompliance: { frameworks: [ISO27001, SOC3] }\n');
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
  assert.deepEqual(locked.config.compliance, { frameworks: ['ISO27001', 'DPDP'], blockOn: ['blocking'], scf: { release: '2026.4' }, lock: true });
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

test('frameworksFor merges org, brief and profile extras; checkPlan cross-checks decisions, exclusions, routing and NFRs', () => {
  assert.deepEqual(compliance.frameworksFor({ config: { compliance: { frameworks: ['ISO27001'] } }, brief: { compliance: { extraFrameworks: ['DPDP', 'ISO27001'] } }, profile: { extraFrameworks: ['DPDP'] } }),
    { org: ['ISO27001'], extra: ['DPDP'], all: ['ISO27001', 'DPDP'] });
  assert.deepEqual(compliance.frameworksFor({}), { org: [], extra: [], all: [] });
  const plan = PLAN();
  const profile = PROFILE();
  assert.deepEqual(compliance.checkPlan(plan, { config, profile }), []);
  const errs = (mut, opts = { config, profile }) => { const p = clone(plan); mut(p); return compliance.checkPlan(p, opts).join('\n'); };
  assert.match(errs((p) => p.frameworks.pop()), /framework DPDP has no decision/);
  assert.match(errs(() => {}, { config: { compliance: { frameworks: ['ISO27001'] } } }), /DPDP is neither in compliance.frameworks nor in extraFrameworks/);
  assert.equal(errs(() => {}, { config: { compliance: { frameworks: ['ISO27001'] } }, profile: { ...profile, extraFrameworks: ['DPDP'] } }), '');
  assert.match(errs((p) => p.frameworks.push(clone(p.frameworks[1]))), /DPDP is decided 2 times/);
  assert.match(errs((p) => { p.exclusions.push({ control: 'PRIV-COOKIES-01', reason: 'not a control' }); }), /exclusion PRIV-COOKIES-01 is not a control of the library/);
  assert.match(errs((p) => { p.exclusions.push({ control: 'PCI-SAD-01', reason: 'PCI-DSS is not decided' }); }), /exclusion PCI-SAD-01 is not needed by any applying framework/);
  assert.match(errs((p) => { p.exclusions.push(clone(p.exclusions[0])); }), /exclusion DPDP-SDF-01 is listed twice/);
  assert.match(errs((p) => { p.routing.privacy.paths.push('(unclosed'); }), /routing.privacy path "\(unclosed" is not a valid regular expression/);
  assert.match(errs((p) => { p.requirements[0].controls = ['PCI-SAD-01']; }), /cites PCI-SAD-01, which no applying framework needs/);
  assert.match(errs((p) => { p.requirements[0].controls = ['PRIV-CHILD-01']; }), /cites PRIV-CHILD-01, which is not applicable: applies only when the app processes children's data/);
  assert.match(errs((p) => { p.requirements[0].controls = ['DPDP-SDF-01']; }), /cites DPDP-SDF-01, which is not applicable: The org has not been notified/);
  assert.match(errs(() => {}, { config, profile: { ...profile, inferred: [{ fact: 'budget', reason: 'x' }] } }), /inferred fact budget is not a questionnaire answer/);
  assert.equal(errs((p) => { p.requirements[0].controls = ['PRIV-CHILD-01']; }, { config }), '', 'without a profile only the library is checked');
});

test('route: a domain agent reviews a PR when its paths or keywords match; domains without applicable controls never do', () => {
  const plan = PLAN();
  const scope = compliance.computeScope({ plan, profile: PROFILE() });
  const r = compliance.route(scope, plan, ['src/teams/teams.service.ts', 'README.md'], '+ const x = 1');
  assert.deepEqual(r.agents, ['compliance-privacy'], JSON.stringify(r));
  assert.match(r.reasons['compliance-privacy'][0], /path src\/teams\/teams.service.ts/);
  // The other domains use the plugin's default rule.
  assert.deepEqual(compliance.route(scope, plan, ['src/logger/index.ts'], '').agents, ['compliance-logging']);
  assert.deepEqual(compliance.route(scope, plan, ['src/auth/guard.ts'], '').agents, ['compliance-identity']);
  assert.deepEqual(compliance.route(scope, plan, ['docs/intro.md'], '+ Contact us by EMAIL').agents, ['compliance-privacy']);
  assert.deepEqual(compliance.route(scope, plan, ['docs/intro.md', 'src/pages/Home.tsx'], '+ <h1>Hello</h1>').agents, []);
  assert.deepEqual(compliance.route(scope, plan, ['src/billing/card.ts'], '').agents, ['compliance-privacy', 'compliance-appsec'], 'no sector agent without PCI-DSS');
  assert.deepEqual(compliance.route(null, plan, ['src/auth/a.ts']).agents, []);
});

test('generated compliance-<domain> profiles: valid, renamed, scope section with controls and clauses before the generic body', (t) => {
  const root = tmpProject(t);
  const plan = PLAN();
  const profile = PROFILE();
  const scope = compliance.computeScope({ plan, profile });
  const R = path.join(root, '.brief2app', 'runs', '20261226-000000-abcdef');
  const r = compliance.writeAgents({ projectRoot: root, runDir: R, scope, plan, profile, config });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.written.filter((f) => f.includes(`${path.sep}.claude${path.sep}`)).map((f) => path.basename(f, '.md')), scope.agents);
  assert.equal(r.written.filter((f) => f.includes(`${path.sep}.opencode${path.sep}`)).length, scope.agents.length, 'every agent is also written for opencode');
  // Each applicable control is given to exactly one agent.
  const given = new Map();
  for (const f of r.written.filter((x) => x.includes(`${path.sep}.claude${path.sep}`))) for (const m of fs.readFileSync(f, 'utf8').matchAll(/^- \*\*([A-Z0-9-]+)\*\* /gm)) given.set(m[1], [...(given.get(m[1]) ?? []), path.basename(f)]);
  assert.deepEqual([...given.keys()].sort(), scope.controls.filter((c) => c.applicable).map((c) => c.id).sort());
  for (const [id, files] of given) assert.equal(files.length, 1, `${id} is owned by ${files}`);

  const file = path.join(root, '.claude', 'agents', 'compliance-privacy.md');
  const text = fs.readFileSync(file, 'utf8');
  const c = checkProfile(text, file, { plugin: false });
  assert.deepEqual(c.errors, []);
  const generic = checkProfile(fs.readFileSync(compliance.GENERIC_REVIEWER, 'utf8'), 'compliance-reviewer.md').profile;
  assert.deepEqual([c.profile.name, c.profile.x.role, c.profile.x.tier], ['compliance-privacy', 'compliance-privacy', 'review']);
  assert.deepEqual([c.profile.frontmatter.tools, c.profile.frontmatter.model], [generic.frontmatter.tools, generic.frontmatter.model]);
  assert.deepEqual(c.profile.x.outputs, generic.x.outputs);
  assert.match(text, /^description: "Privacy compliance reviewer for this app: checks its \d+ applicable privacy controls once for ISO27001, DPDP/m);
  assert.ok(text.includes(compliance.GENERATED_MARKER));
  const section = text.indexOf('## Your domain and this app');
  assert.ok(section > 0 && section < text.indexOf('You are a Compliance Reviewer at brief2app'));
  for (const s of ['`privacy` (Privacy)', 'ISO27001 (The org lists ISO27001', R, '**PRIV-NOTICE-01** Privacy notice at or before collection (stage: requirements, build)',
    '  - Clauses: DPDP s5', 'Personal data: customer', 'Transactional email provider (task assignment emails, us, gets personal data)', 'team-tasks: Node.js API and React UI',
    'Features: payments, publicSignup, multiTenant, crossBorder', 'Inferred, not confirmed by the human: marketing', '`(^|/)(users|teams|invites|billing)/`', 'blocking',
    "- PRIV-CHILD-01 Children: age assurance and verifiable parental consent: applies only when the app processes children's data", '- DPDP-SDF-01 Significant Data Fiduciary duties: The org has not been notified']) {
    assert.ok(text.includes(s), s);
  }
  assert.ok(!text.includes('**PRIV-CHILD-01**'), 'excluded controls are not given');
  assert.throws(() => compliance.renderAgent({ domain: 'sector', scope, plan, profile, config, runDir: R }), /no applicable controls/);

  // A hand-written profile is kept; generated profiles no longer wanted (and old per-framework ones) are removed.
  fs.writeFileSync(path.join(root, '.claude', 'agents', 'compliance-ops.md'), fs.readFileSync(compliance.GENERIC_REVIEWER, 'utf8').replace(/compliance-reviewer/g, 'compliance-ops'));
  fs.writeFileSync(path.join(root, '.claude', 'agents', 'compliance-iso27001.md'), `---\n${compliance.GENERATED_MARKER}\nname: compliance-iso27001\n---\n`);
  const small = compliance.computeScope({ plan: { ...plan, frameworks: [plan.frameworks[0], { ...plan.frameworks[1], applies: false }] }, profile: INTERNAL() });
  const again = compliance.writeAgents({ projectRoot: root, runDir: R, scope: small, plan, profile: INTERNAL(), config });
  assert.deepEqual(again.kept.map((f) => path.basename(f)), ['compliance-ops.md']);
  assert.ok(again.removed.map((f) => path.basename(f)).includes('compliance-iso27001.md'));
  assert.ok(!small.agents.includes('compliance-thirdparty'), 'an internal app without third parties has no third-party agent');
  assert.ok(again.removed.map((f) => path.basename(f)).includes('compliance-thirdparty.md'));
});

test('compliance-officer and compliance-reviewer: valid review-tier profiles; the reviewer is read-only on code', () => {
  for (const [file, role, schema] of [['agents/review/compliance-officer.md', 'compliance-officer', 'compliance-plan.schema.json'], ['agents/review/compliance-reviewer.md', 'compliance-reviewer', 'compliance-results.schema.json']]) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const r = checkProfile(text, file);
    assert.deepEqual(r.errors, [], file);
    assert.deepEqual([r.profile.x.role, r.profile.x.tier, r.profile.frontmatter.model], [role, 'review', 'opus']);
    assert.ok(r.profile.x.outputs.some((o) => o.schema === schema), file);
    assert.match(text, /not legal advice|not law/i, file);
    assert.match(text, /## Contract[\s\S]*```json\n\{"status": "done"/, file);
    assert.doesNotMatch(text, /ISO27001|DPDP/, `${file} names no framework as a default`);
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
const findings = (agent, phase, severity) => JSON.stringify({ phase, reviewer: agent, findings: severity ? [{ id: 'F-001', severity, file: 'src/a.ts', summary: 's', control: 'LOG-EVENTS-01', clauses: ['ISO27001 A.8.15'] }] : [] });
const DOMAIN_AGENTS = ['compliance-privacy', 'compliance-appsec', 'compliance-identity', 'compliance-logging', 'compliance-data', 'compliance-ops', 'compliance-thirdparty'];

test('CLI: a run with org frameworks gets the compliance step; brief frontmatter answers are kept', (t) => {
  const brief = '---\ncompliance:\n  audience: [internal]\n  personalData: [employee]\n  features: { payments: false }\n  extraFrameworks: [DPDP]\n---\n# Leave tracker\n\nAn internal leave tracker for staff with manager approval and HR reports.\n';
  const a = start(t, { org: 'schemaVersion: 1\ncompliance: { frameworks: [ISO27001] }\n', brief });
  assert.equal(a.next, 'compliance');
  const b = JSON.parse(fs.readFileSync(art(a.R, 'brief.json'), 'utf8'));
  assert.deepEqual(b.compliance, { audience: ['internal'], personalData: ['employee'], features: { payments: false }, extraFrameworks: ['DPDP'] });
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
  assert.deepEqual([check.code, check.json.valid, check.json.agents], [0, true, []]);
  assert.equal(ctx.b2a('compliance', 'bogus', ctx.runId).code, 64);
});

test('CLI: check, scope, agents, route and evidence; G1 to G4 with domain agents, re-evaluation and derived evidence', (t) => {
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
  assert.deepEqual(check.json.agents, DOMAIN_AGENTS);
  assert.deepEqual([check.json.blockOn, check.json.scopeStale, check.json.excluded[0].id, check.json.excluded[0].confirm], [['blocking'], true, 'DPDP-SDF-01', true]);

  // G1: the scope must be current; the gate shows the excluded controls and inferred facts.
  for (const n of ['gap-report.json', 'architecture.json', 'plan.json']) cp(R, n);
  const req = readFix('requirements.json');
  req.requirements.push({ id: 'NFR-010', title: 'Privacy notice at sign-up', type: 'compliance', priority: 'should', acceptance: ['notice before account creation'], origin: 'compliance:PRIV-NOTICE-01' });
  fs.writeFileSync(art(R, 'requirements.json'), JSON.stringify(req));
  assert.equal(b2a('gaps', 'normalize', runId).code, 0);
  assert.match(b2a('gate', runId, 'G1').json.errors.join(), /compliance-scope.json is out of date .*run "compliance agents <run>"/);
  const sc = b2a('compliance', 'scope', runId);
  assert.equal(sc.code, 0, sc.stdout);
  assert.deepEqual([sc.json.agentsAdded, sc.json.newlyApplicable.length > 40, sc.json.next], [DOMAIN_AGENTS, true, 'run "compliance agents" so each newly applicable control reaches its domain agent']);
  assert.equal(b2a('compliance', 'scope', runId).json.next, 'no change for the agents');
  const g1 = b2a('gate', runId, 'G1').json;
  assert.equal(g1.ready, true, JSON.stringify(g1));
  assert.deepEqual(g1.complianceExcluded.map((e) => e.id).slice(0, 2), ['DPDP-SDF-01', 'PRIV-CHILD-01']);
  assert.deepEqual(g1.complianceInferred, [{ fact: 'marketing', reason: 'the brief mentions no marketing emails' }]);
  assert.equal(b2a('gaps', 'apply', runId, '--accept', 'GAP-001,GAP-002', '--reject', 'GAP-003').code, 0);
  assert.equal(b2a('approve', runId, '--gate', 'G1').code, 0);
  b2a('record-artifact', runId, 'architecture', 'artifacts/architecture.json', '--depends-on', 'requirements');
  assert.equal(b2a('plan', 'render', runId).code, 0);

  // G2: domain agents exist, every plan NFR is in requirements.json, every agent reviewed the architecture cleanly.
  const g2 = () => b2a('gate', runId, 'G2').json;
  let errors = g2().errors.join('\n');
  assert.match(errors, /compliance agent compliance-privacy not found/);
  assert.match(errors, /requirements.json has no requirement with origin compliance:<id> for LOG-EVENTS-01 \(the plan's compliance NFRs\)/);
  assert.match(errors, /compliance-thirdparty findings missing for architecture \(review-findings-compliance-thirdparty-architecture.json\)/);
  const agents = b2a('compliance', 'agents', runId);
  assert.equal(agents.code, 0, agents.stdout);
  assert.deepEqual([...new Set(agents.json.written.map((f) => path.basename(f, '.md')))], DOMAIN_AGENTS);
  const pv = b2a('profiles', 'validate');
  assert.equal(pv.json.valid, true, JSON.stringify(pv.json));
  assert.ok(b2a('profiles', 'list').json.profiles.some((p) => p.name === 'compliance-privacy' && p.origin === 'project'));
  const plan = readFix('compliance-plan.json');
  plan.requirements = plan.requirements.filter((r) => r.controls.includes('PRIV-NOTICE-01'));
  fs.writeFileSync(art(R, 'compliance-plan.json'), JSON.stringify(plan));
  for (const a of DOMAIN_AGENTS) write(art(R, `review-findings-${a}-architecture.json`), findings(a, 'architecture'));
  write(art(R, 'review-findings-compliance-privacy-architecture.json'), findings('compliance-privacy', 'architecture', 'blocking'));
  assert.deepEqual(g2().errors, ['compliance-privacy has 1 finding(s) with a blocking severity (blocking) for architecture (review-findings-compliance-privacy-architecture.json)']);
  write(art(R, 'review-findings-compliance-privacy-architecture.json'), findings('compliance-logging', 'architecture'));
  assert.match(g2().errors.join(), /reviewer must be "compliance-privacy"/);
  write(art(R, 'review-findings-compliance-privacy-architecture.json'), '{');
  assert.match(g2().errors.join(), /not valid JSON/);
  write(art(R, 'review-findings-compliance-privacy-architecture.json'), findings('compliance-privacy', 'architecture', 'major'));
  const ready = g2();
  assert.equal(ready.ready, true, JSON.stringify(ready));
  assert.equal(ready.complianceExcluded[0].id, 'DPDP-SDF-01');

  // Re-evaluation: file uploads added to the profile -> the scope is stale until "compliance agents" hands the upload control to appsec.
  const profile = readFix('compliance-profile.json');
  profile.features.fileUploads = true;
  fs.writeFileSync(art(R, 'compliance-profile.json'), JSON.stringify(profile));
  assert.match(g2().errors.join(), /compliance-scope.json is out of date/);
  const re = b2a('compliance', 'agents', runId);
  assert.deepEqual([re.json.newlyApplicable, re.json.agentsAdded], [[{ id: 'APPSEC-UPLOAD-01', agent: 'compliance-appsec' }], []]);
  assert.match(fs.readFileSync(path.join(ctx.root, '.claude', 'agents', 'compliance-appsec.md'), 'utf8'), /\*\*APPSEC-UPLOAD-01\*\* File upload safety/);
  assert.equal(g2().ready, true);
  // The plan must still decide every org framework.
  fs.writeFileSync(art(R, 'compliance-plan.json'), JSON.stringify({ ...plan, frameworks: [plan.frameworks[0]] }));
  assert.match(g2().errors.join(), /framework DPDP has no decision/);
  fs.rmSync(art(R, 'compliance-plan.json'));
  assert.match(g2().errors.join(), /compliance-plan.json missing \(compliance.frameworks: ISO27001, DPDP\)/);
  fs.writeFileSync(art(R, 'compliance-plan.json'), JSON.stringify(plan));
  assert.equal(b2a('approve', runId, '--gate', 'G2').code, 0);

  // G3: blocking compliance findings block; a phase review round needs every domain agent's file.
  const P = art(R, 'phase-P1');
  write(path.join(P, 'phase-report.md'), '# P1');
  for (const r of ['code-reviewer', 'security-reviewer']) write(path.join(P, `review-findings-${r}.json`), JSON.stringify({ findings: [] }));
  write(path.join(P, 'qa-report.json'), JSON.stringify({ phase: 'P1', passed: true, checks: [{ name: 'test', command: 'npm test', passed: true }], exitCriteria: [{ criterion: 'works', met: true }] }));
  const g3 = () => b2a('gate', runId, 'G3', '--phase', 'P1').json;
  assert.equal(g3().ready, true, 'no phase review round and no PR-mode files yet');
  write(path.join(P, 'review-findings-compliance-privacy-T2.json'), findings('compliance-privacy', 'P1', 'blocking'));
  assert.match(g3().errors.join(), /compliance-privacy has 1 finding\(s\) .* \(review-findings-compliance-privacy-T2.json\)/);
  write(path.join(R, 'artifacts', 'pr-tracker.json'), JSON.stringify({ prs: { 'o/r#2': { taskId: 'T2', state: 'closed' } } }));
  assert.equal(g3().ready, true, 'a dropped task no longer counts');
  write(path.join(P, 'review-findings-compliance-privacy-T3.json'), findings('compliance-privacy', 'P1', 'major'));
  write(path.join(P, 'review-findings-compliance-sector-T3.json'), findings('compliance-sector', 'P1', 'blocking'));
  assert.equal(g3().ready, true, 'findings of an agent the app does not have are ignored');

  const git = (...a) => { const r = spawnSync('git', ['-C', ctx.root, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't');
  write(path.join(ctx.root, 'README.md'), 'x'); git('add', 'README.md'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'b2a/x/phase-P1');
  write(path.join(ctx.root, 'src/teams/invite.ts'), 'export const invite = 1;\n'); git('add', 'src'); git('commit', '-qm', 'invite');
  write(path.join(P, 'review-findings-compliance-logging.json'), findings('compliance-logging', 'P1', 'blocking'));
  const scope = b2a('review-scope', runId, '--phase', 'P1', '--base', 'main', '--branch', 'b2a/x/phase-P1');
  // The phase round is routed too: only domains with a matching change review it; G3 accepts the skipped ones.
  assert.deepEqual(scope.json.complianceAgents, ['compliance-privacy']);
  assert.deepEqual(scope.json.complianceSkipped.map((s) => s.agent), DOMAIN_AGENTS.slice(1));
  assert.equal(fs.existsSync(path.join(P, 'review-findings-compliance-logging.json')), false, 'review-scope clears last round');
  const missing = g3().errors.join('\n');
  assert.match(missing, /compliance-privacy findings missing for P1/);
  for (const a of DOMAIN_AGENTS.slice(1)) assert.doesNotMatch(missing, new RegExp(`${a} findings missing`));
  write(path.join(P, 'review-findings-compliance-privacy.json'), findings('compliance-privacy', 'P1'));
  write(path.join(P, 'review-findings-compliance-privacy.json'), findings('compliance-privacy', 'P1', 'minor'));
  assert.equal(g3().ready, true, JSON.stringify(g3()));

  // blockOn from the org config: major findings block too.
  const effFile = path.join(R, 'effective-config.json');
  const eff = JSON.parse(fs.readFileSync(effFile, 'utf8'));
  eff.config.compliance.blockOn = ['blocking', 'major'];
  fs.writeFileSync(effFile, JSON.stringify(eff));
  assert.match(g3().errors.join(), /compliance-privacy has 1 finding\(s\) with a blocking severity \(blocking, major\) for P1 \(review-findings-compliance-privacy-T3.json\)/);
  eff.config.compliance.blockOn = ['blocking'];
  fs.writeFileSync(effFile, JSON.stringify(eff));

  // route: which domain agents review a PR's diff.
  const route = b2a('compliance', 'route', runId, '--base', 'main', '--branch', 'b2a/x/phase-P1');
  assert.equal(route.code, 0, route.stderr);
  assert.deepEqual(route.json.agents, ['compliance-privacy'], JSON.stringify(route.json));
  assert.equal(b2a('compliance', 'route', runId, '--base', 'main').code, 64);

  // G4: every domain agent's per-control results, then the per-framework evidence rendered by the CLI.
  let g4 = b2a('gate', runId, 'G4').json.errors.join('\n');
  for (const a of DOMAIN_AGENTS) assert.match(g4, new RegExp(`compliance-results-${a.slice(11)}.json missing`));
  assert.match(g4, /compliance-evidence-iso27001.md missing: run "compliance evidence <run>"/);
  const sj = JSON.parse(fs.readFileSync(art(R, 'compliance-scope.json'), 'utf8'));
  for (const a of DOMAIN_AGENTS) {
    const controls = sj.controls.filter((c) => c.agent === a && c.applicable).map((c) => ({ id: c.id, status: 'met', evidence: [`artifacts/phase-P1/review-findings-${a}.json`] }));
    write(art(R, `compliance-results-${a.slice(11)}.json`), JSON.stringify({ version: 1, reviewer: a, controls }));
  }
  g4 = b2a('gate', runId, 'G4').json.errors.join('\n');
  assert.doesNotMatch(g4, /compliance-results/);
  assert.match(g4, /compliance-evidence-dpdp.md missing/);
  const ev = b2a('compliance', 'evidence', runId);
  assert.equal(ev.code, 0, ev.stdout);
  assert.deepEqual(ev.json.written.map((f) => path.basename(f)), ['compliance-evidence-iso27001.md', 'compliance-evidence-dpdp.md']);
  assert.match(fs.readFileSync(art(R, 'compliance-evidence-dpdp.md'), 'utf8'), /\| PRIV-CHILD-01 .* \| s9\(1\) \| Not applicable: applies only when the app processes children's data/);
  assert.doesNotMatch(b2a('gate', runId, 'G4').json.errors.join('\n'), /compliance/);
  write(art(R, 'compliance-evidence-dpdp.md'), '# hand-edited\n');
  assert.match(b2a('gate', runId, 'G4').json.errors.join(), /compliance-evidence-dpdp.md is out of date/);
  // Evidence needs a current scope.
  profile.features.ai = true;
  fs.writeFileSync(art(R, 'compliance-profile.json'), JSON.stringify(profile));
  const stale = b2a('compliance', 'evidence', runId);
  assert.deepEqual([stale.code, stale.json.errors], [1, ['compliance-scope.json is out of date: run "compliance agents <run>" first']]);
  fs.writeFileSync(art(R, 'compliance-profile.json'), '{');
  assert.equal(b2a('compliance', 'check', runId).code, 1);
});

test('gateErrors: nothing to check without frameworks or for G5; G1 needs the profile and plan', (t) => {
  const dir = tmpProject(t);
  assert.deepEqual(compliance.gateErrors(dir, 'G2', { config: {} }), []);
  assert.deepEqual(compliance.gateErrors(dir, 'G5', { config }), []);
  assert.match(compliance.gateErrors(dir, 'G1', { config }).join(), /compliance-profile.json missing/);
  write(path.join(dir, 'artifacts', 'compliance-profile.json'), '{');
  assert.match(compliance.gateErrors(dir, 'G2', { config }).join(), /compliance-profile.json: not valid JSON/);
});
