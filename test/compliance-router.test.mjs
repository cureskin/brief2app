// Compliance router: frameworks from the profile's facts (applicability table), officer overrides, the G1 review list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpProject, cli, FIX, write, readFix } from './helpers.mjs';
import { validate } from '../lib/util/validate.mjs';
import * as compliance from '../lib/core/compliance/compliance.mjs';

const clone = (v) => JSON.parse(JSON.stringify(v));
const FEATURES_OFF = { payments: false, ai: false, fileUploads: false, publicSignup: false, multiTenant: false, mobileApp: false, dataSharing: false, crossBorder: false };
/** A customer app with personal data of people in `where`, nothing else switched on. */
const profileIn = (where, extra = {}) => ({ ...readFix('compliance-profile.json'), dataSubjectLocations: where, features: { ...FEATURES_OFF }, inferred: [], ...extra });
const orgOf = (...frameworks) => ({ compliance: { frameworks, blockOn: ['blocking'] } });
const decide = (config, profile, opts = {}) => Object.fromEntries(compliance.applicability({ config, profile, ...opts }).map((r) => [r.framework, r]));

// ---------------------------------------------------------------- applicability table

test('applicability table: one rule per catalogue framework; conditions parse; libraryErrors stays clean', () => {
  assert.deepEqual(compliance.applicabilityErrors(), []);
  assert.deepEqual(compliance.libraryErrors(), []);
  const table = compliance.applicabilityTable();
  assert.deepEqual([...table.rules.keys()].sort(), [...compliance.frameworkIds()].sort());
  const manual = [...table.rules.values()].filter((r) => r.manual && r.when === undefined).map((r) => r.framework).sort();
  assert.deepEqual(manual, ['CMMC', 'DORA', 'FedRAMP', 'HITRUST', 'MAS-TRM', 'NIS2', 'SAMA-CSF', 'SOX-ITGC']);
  assert.ok(table.groups.EU.includes('de') && table.groups.IN.includes('india'));
});

test('applicability: health data -> HIPAA, Indian users -> DPDP, card data -> PCI-DSS; no EU users -> GDPR does not apply, with a reason', () => {
  const config = orgOf('HIPAA', 'DPDP', 'PCI-DSS', 'GDPR', 'ISO27001');
  const p = profileIn(['IN'], { personalData: ['customer', 'sensitive'], sensitiveCategories: ['health'], features: { ...FEATURES_OFF, payments: true, cardData: true } });
  const r = decide(config, p);
  assert.deepEqual(Object.keys(r), ['HIPAA', 'DPDP', 'PCI-DSS', 'GDPR', 'ISO27001']);
  assert.deepEqual(r.HIPAA, { framework: 'HIPAA', applies: true, reason: 'sensitiveCategories is one of health' });
  assert.deepEqual([r.DPDP.applies, r.DPDP.reason], [true, 'the app processes personal data and dataSubjectLocations is one of IN']);
  assert.deepEqual([r['PCI-DSS'].applies, r['PCI-DSS'].reason], [true, 'the app stores, processes or transmits payment card data']);
  assert.deepEqual([r.GDPR.applies, r.GDPR.reason], [false, 'applies only when the app processes personal data and dataSubjectLocations is one of EU; dataSubjectLocations is IN']);
  assert.deepEqual(r.ISO27001, { framework: 'ISO27001', applies: true, reason: 'the org applies it to every app in its scope' });
});

test('applicability: a missing fact gives undetermined, never a guess; groups, wildcards and implied facts', () => {
  const config = orgOf('PCI-DSS', 'HIPAA', 'GDPR', 'EU-AI-Act', 'COPPA');
  // Payments without the card-data answer: PCI-DSS undetermined. Sensitive data without categories: HIPAA undetermined.
  const p = profileIn(['de'], { personalData: ['sensitive'], features: { ...FEATURES_OFF, payments: true }, childrenData: undefined });
  const r = decide(config, p);
  assert.deepEqual([r['PCI-DSS'].applies, r['PCI-DSS'].reason], ['undetermined', 'the profile does not give features.cardData, which decides whether the app stores, processes or transmits payment card data']);
  assert.equal(r.HIPAA.applies, 'undetermined');
  assert.match(r.HIPAA.reason, /does not give sensitiveCategories/);
  assert.equal(r.GDPR.applies, true, 'DE is in the EU group (case-insensitive)');
  assert.equal(r['EU-AI-Act'].applies, false, 'and with a false part is false even when another part is unknown');
  assert.equal(r.COPPA.applies, 'undetermined');
  // No payments implies no card data; no sensitive data implies no categories.
  const q = profileIn(['worldwide']);
  const s = decide(config, q);
  assert.deepEqual([s['PCI-DSS'].applies, s.HIPAA.applies, s.GDPR.applies], [false, false, true]);
  assert.match(s.HIPAA.reason, /sensitiveCategories is empty/);
  // or: true wins over unknown; not of unknown stays unknown.
  const table = compliance.applicabilityTable();
  const rule = (when) => ({ framework: 'X', when, ast: compliance.parseCondition(when) });
  const unknown = { personalData: ['customer'] };
  assert.equal(compliance.applyRule(rule('features.ai or personal'), unknown, table).applies, true);
  assert.equal(compliance.applyRule(rule('features.ai or marketing'), unknown, table).applies, 'undetermined');
  assert.equal(compliance.applyRule(rule('not features.ai'), unknown, table).applies, 'undetermined');
  assert.equal(compliance.applyRule(rule('features.ai or marketing'), { features: { ai: false }, marketing: false }, table).applies, false);
  assert.match(compliance.applyRule(rule('not external'), { audience: ['public'] }, table).reason, /people outside the org use it holds/);
  assert.equal(compliance.applyRule({ framework: 'X', when: 'bogus(' }, {}, table).applies, 'undetermined');
});

test('applicability: manual rules need the human when their condition holds; existing projects apply org frameworks; extras use the table', () => {
  const config = orgOf('CCPA-CPRA', 'FedRAMP', 'APP-AU', 'GDPR');
  const r = decide(config, profileIn(['US-CA']));
  assert.deepEqual(r['CCPA-CPRA'].applies, 'undetermined');
  assert.match(r['CCPA-CPRA'].reason, /^needs the human: does the org is a for-profit business .*\? \(the app processes personal data and dataSubjectLocations is one of US-CA\)$/);
  assert.match(r.FedRAMP.reason, /^needs the human: does the app is, or will be, offered to US federal agencies .*\?$/);
  assert.equal(r['APP-AU'].applies, false, 'a manual rule whose condition is false does not apply');
  const existing = decide(config, profileIn(['US-CA']), { orgDefault: true });
  for (const id of config.compliance.frameworks) assert.deepEqual([existing[id].applies, existing[id].reason], [true, 'org framework: applies by default to existing projects']);
  const extra = decide(orgOf('ISO27001'), profileIn(['IN'], { extraFrameworks: ['DPDP', 'GDPR'] }), { orgDefault: true });
  assert.deepEqual([extra.ISO27001.applies, extra.DPDP.applies, extra.GDPR.applies], [true, true, false]);
  // A framework without a rule (a table edited by mistake) is undetermined.
  const empty = compliance.applicabilityTable({ text: 'rules: []\n' });
  assert.deepEqual(compliance.applicability({ config, profile: {}, table: empty })[0], { framework: 'CCPA-CPRA', applies: 'undetermined', reason: 'no rule in applicability.yaml' });
});

test('applicabilityErrors: missing, duplicate and unknown frameworks, bad conditions, rules without when or manual, bad YAML', () => {
  const text = [
    'rules:',
    '  - { framework: ISO27001, when: always }',
    '  - { framework: ISO27001, when: personal }',
    '  - { framework: SOC3, when: always }',
    '  - { framework: GDPR, when: "features.blockchain" }',
    '  - { framework: DPDP }',
    '  - { framework: HIPAA, manual: "" }',
    '  - { when: always }',
  ].join('\n');
  const errs = compliance.applicabilityErrors(compliance.applicabilityTable({ text }), ['ISO27001', 'GDPR', 'DPDP', 'HIPAA', 'PCI-DSS']).join('\n');
  for (const re of [/ISO27001 has two rules/, /SOC3 is not in the framework catalogue/, /\(GDPR\): condition "features.blockchain": unknown fact/, /\(DPDP\): needs when or manual/,
    /\(HIPAA\): manual must say what the human confirms/, /rules\[6\]: needs a framework/, /framework PCI-DSS has no rule/]) assert.match(errs, re);
  assert.match(compliance.applicabilityErrors(compliance.applicabilityTable({ text: 'rules: [' }), []).join(), /applicability.yaml: /);
});

// ---------------------------------------------------------------- plan decisions against the table

test('checkPlan: a decision against the table needs an override with a reason; overrides only where the table decides', () => {
  const config = orgOf('ISO27001', 'DPDP', 'GDPR', 'CCPA-CPRA');
  const profile = profileIn(['IN', 'US-CA']);
  const plan = clone(readFix('compliance-plan.json'));
  plan.frameworks = [
    { id: 'ISO27001', applies: true, reason: 'org security framework', source: 'org' },
    { id: 'DPDP', applies: true, reason: 'Indian customers', source: 'org' },
    { id: 'GDPR', applies: false, reason: 'no EU users', source: 'org' },
    { id: 'CCPA-CPRA', applies: false, reason: 'the org is below every CCPA threshold', source: 'org' },
  ];
  assert.deepEqual(compliance.checkPlan(plan, { config, profile }), []);
  // GDPR marked as applying although the table says it does not.
  plan.frameworks[2].applies = true;
  assert.match(compliance.checkPlan(plan, { config, profile }).join(), /framework GDPR: the applicability table says it does not apply \(applies only when .*\); follow the table, or add an overrides entry with the reason/);
  plan.overrides = [{ framework: 'GDPR', reason: 'EU subsidiary staff use it: the human asked for GDPR anyway' }];
  assert.deepEqual(compliance.checkPlan(plan, { config, profile }), []);
  assert.ok(validate('compliance-plan.schema.json', plan).valid);
  // Overrides where none is needed, twice, or for a framework the plan does not decide.
  plan.overrides.push({ framework: 'DPDP', reason: 'no reason needed here at all' }, { framework: 'CCPA-CPRA', reason: 'below the thresholds per the human' }, { framework: 'GDPR', reason: 'listed a second time' }, { framework: 'HIPAA', reason: 'not decided by this plan' });
  const errs = compliance.checkPlan(plan, { config, profile }).join('\n');
  for (const re of [/override DPDP: the plan agrees with the applicability table, so remove the override/, /override CCPA-CPRA: the table leaves it undetermined .* without an override/,
    /override GDPR is listed twice/, /override HIPAA: the plan has no decision for it/]) assert.match(errs, re);
  assert.equal(validate('compliance-plan.schema.json', { ...plan, overrides: [{ framework: 'GDPR', reason: 'short' }] }).valid, false);
  // Without a profile the table is not consulted.
  assert.doesNotMatch(compliance.checkPlan(plan, { config }).join(), /override/);
});

test('applicabilityReview: undetermined decisions and overrides for the human at G1', () => {
  const plan = { frameworks: [
    { id: 'ISO27001', applies: true, reason: 'org' },
    { id: 'CCPA-CPRA', applies: false, reason: 'below thresholds' },
    { id: 'GDPR', applies: true, reason: 'human asked' },
  ], overrides: [{ framework: 'GDPR', reason: 'EU staff use it, per the human' }] };
  const results = compliance.applicability({ config: orgOf('ISO27001', 'CCPA-CPRA', 'GDPR'), profile: profileIn(['US-CA']) });
  const review = compliance.applicabilityReview(plan, results);
  assert.deepEqual(review.undetermined.map((u) => [u.framework, u.applies, u.reason]), [['CCPA-CPRA', false, 'below thresholds']]);
  assert.match(review.undetermined[0].table, /^needs the human/);
  assert.deepEqual(review.overrides.map((o) => [o.framework, o.applies, o.reason]), [['GDPR', true, 'EU staff use it, per the human']]);
  assert.deepEqual(compliance.applicabilityReview(undefined, results), { undetermined: [], overrides: [] });
});

test('compliance profile: features.cardData is optional; the officer copy of every rule stays in the framework files', () => {
  const p = readFix('compliance-profile.json');
  assert.ok(validate('compliance-profile.schema.json', { ...p, features: { ...p.features, cardData: true } }).valid);
  assert.equal(validate('compliance-profile.schema.json', { ...p, features: { ...p.features, cardData: 'yes' } }).valid, false);
  for (const id of compliance.frameworkIds()) {
    assert.match(fs.readFileSync(path.join(compliance.FRAMEWORKS_DIR, `${id}.md`), 'utf8'), new RegExp(`The ${id} rule in \`defaults/compliance/applicability.yaml\``), id);
  }
});

// ---------------------------------------------------------------- CLI

function start(t, org = 'schemaVersion: 1\ncompliance: { frameworks: [ISO27001, DPDP, GDPR] }\n') {
  const root = tmpProject(t);
  write(path.join(root, '.brief2app', 'org-config.yaml'), org);
  const r = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(r.code, 0, r.stderr);
  const R = path.join(root, '.brief2app', 'runs', r.json.runId);
  return { root, runId: r.json.runId, R, b2a: (...a) => cli(root, a) };
}
const art = (R, rel) => path.join(R, 'artifacts', rel);

test('CLI: compliance applicability before the plan; check and G1 list undetermined decisions and overrides', (t) => {
  const { runId, R, b2a } = start(t);
  let r = b2a('compliance', 'applicability', runId);
  assert.deepEqual([r.code, r.json.errors], [1, ['compliance-profile.json missing: run the questionnaire first']]);
  const profile = readFix('compliance-profile.json');
  delete profile.storage;
  write(art(R, 'compliance-profile.json'), JSON.stringify(profile));
  r = b2a('compliance', 'applicability', runId);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.frameworks.map((f) => [f.framework, f.applies]), [['ISO27001', true], ['DPDP', true], ['GDPR', false]]);
  assert.deepEqual(r.json.undetermined, []);
  assert.match(r.json.profileErrors.join(), /storage/, 'a profile still being filled is evaluated, with its schema errors listed');
  assert.deepEqual(JSON.parse(fs.readFileSync(art(R, 'compliance-applicability.json'), 'utf8')).frameworks, r.json.frameworks);

  // The plan follows the table, except one override; check lists it for the human.
  write(art(R, 'compliance-profile.json'), JSON.stringify(readFix('compliance-profile.json')));
  const plan = readFix('compliance-plan.json');
  plan.frameworks.push({ id: 'GDPR', applies: true, reason: 'the human wants GDPR for EU staff', source: 'org' });
  write(art(R, 'compliance-plan.json'), JSON.stringify(plan));
  const bad = b2a('compliance', 'check', runId);
  assert.equal(bad.code, 1);
  assert.match(bad.json.errors.join(), /framework GDPR: the applicability table says it does not apply/);
  plan.overrides = [{ framework: 'GDPR', reason: 'the human wants GDPR for EU staff' }];
  write(art(R, 'compliance-plan.json'), JSON.stringify(plan));
  const ok = b2a('compliance', 'check', runId);
  assert.equal(ok.code, 0, ok.stdout);
  assert.deepEqual([ok.json.undetermined, ok.json.overrides.map((o) => o.framework)], [[], ['GDPR']]);

  const none = start(t, 'schemaVersion: 1\n');
  assert.equal(none.b2a('compliance', 'applicability', none.runId).json.note, 'no compliance frameworks in the effective config or the brief');
});

// ---------------------------------------------------------------- routing: globs, imports, scanner-only, skipped domains

const PLAN = () => readFix('compliance-plan.json');
const SCOPE = () => compliance.computeScope({ plan: PLAN(), profile: readFix('compliance-profile.json') });

test('route: a lockfile-only change runs no domain agent (scanner-only); a lockfile beside code routes by the code', () => {
  const scope = SCOPE();
  const lock = compliance.route(scope, PLAN(), ['package-lock.json', 'apps/web/pnpm-lock.yaml'], { 'package-lock.json': '+ "token": "jwt-decode"\n' });
  assert.deepEqual([lock.agents, lock.reasons, lock.scanner, lock.scannerFiles], [[], {}, ['trivy'], ['package-lock.json', 'apps/web/pnpm-lock.yaml']]);
  assert.deepEqual(lock.skipped.map((s) => s.agent), scope.agents);
  assert.match(lock.skipped[0].reason, /^scanner-only change: every changed file matches a scanner-only rule \(scanner: trivy\)$/);
  // The lockfile's added lines never route a domain (its "token" would hit identity's keyword).
  const mixed = compliance.route(scope, PLAN(), ['package-lock.json', 'src/logger/index.ts'], { 'package-lock.json': 'token jwt', 'src/logger/index.ts': 'export {}' });
  assert.deepEqual([mixed.agents, mixed.scannerFiles], [['compliance-logging'], ['package-lock.json']]);
  assert.match(mixed.skipped.find((s) => s.agent === 'compliance-identity').reason, /^no changed file matches its paths or globs/);
  // package.json (new dependencies) still goes to appsec.
  assert.deepEqual(compliance.route(scope, PLAN(), ['package.json'], {}).agents, ['compliance-appsec']);
  assert.deepEqual(compliance.route(scope, PLAN(), [], '').skipped.length, scope.agents.length, 'an empty change routes nothing');
});

test('route: imports of logger4node route to logging, mongoose to privacy and data; globs and subpaths match', () => {
  const scope = SCOPE();
  const file = 'src/jobs/sync.ts';
  const defaults = PLAN();
  delete defaults.routing.privacy; // the fixture plan's privacy rule has no imports
  const r = compliance.route(scope, defaults, [file], { [file]: "import { Logger } from 'logger4node';\nconst m = require('mongoose');\nimport('@opentelemetry/api/build/x');\nimport './local.css';" });
  assert.deepEqual(r.agents, ['compliance-privacy', 'compliance-logging', 'compliance-data']);
  assert.deepEqual(r.reasons['compliance-logging'], ['import logger4node', 'import @opentelemetry/api/build/x']);
  assert.deepEqual([r.reasons['compliance-privacy'], r.reasons['compliance-data']], [['import mongoose'], ['import mongoose']]);
  assert.deepEqual(compliance.importsOf("export * from 'pino';\nimport x from \"./a\";\nimport 'winston';\nfrom os import path"), ['pino', 'winston']);
  // A plan rule with globs and imports replaces the default rule of its domain.
  const plan = PLAN();
  plan.routing.logging = { globs: ['src/**/audit/*.ts'], imports: ['@acme/log'] };
  const g = compliance.route(scope, plan, ['src/a/audit/x.ts', 'src/b.ts'], { 'src/b.ts': "import { log } from '@acme/log/node';" });
  assert.deepEqual(g.reasons['compliance-logging'], ['glob src/**/audit/*.ts matches src/a/audit/x.ts', 'import @acme/log/node']);
  assert.deepEqual(compliance.route(scope, plan, ['src/logger/index.ts'], '').agents, [], 'the default logging paths no longer apply');
  // A plain text of added lines (older callers) still works for keywords and imports.
  assert.deepEqual(compliance.route(scope, PLAN(), ['src/x.ts'], "const w = require('winston')").agents, ['compliance-logging']);
});

test('addedLinesByFile: added lines per file from a unified diff; deleted files dropped', () => {
  const diff = ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', '@@ -0,0 +1,2 @@', "+import x from 'pino';", '+x()', 'diff --git a/old.ts b/old.ts', '--- a/old.ts', '+++ /dev/null', '-gone', '+++ b/b.ts', '+one'].join('\n');
  assert.deepEqual(compliance.addedLinesByFile(diff), { 'a.ts': "import x from 'pino';\nx()", 'b.ts': 'one' });
});

test('routing rules: plan schema takes a rule or a list with scannerOnly; checkPlan refuses imports on a scanner-only rule', () => {
  const config = orgOf('ISO27001', 'DPDP');
  const plan = PLAN();
  plan.routing.appsec = [{ paths: ['(^|/)api/'] }, { globs: ['**/*.lock'], scannerOnly: true, scanner: 'trivy' }];
  assert.ok(validate('compliance-plan.schema.json', plan).valid, JSON.stringify(validate('compliance-plan.schema.json', plan).errors));
  assert.deepEqual(compliance.checkPlan(plan, { config, profile: readFix('compliance-profile.json') }), []);
  plan.routing.appsec[1].imports = ['lodash'];
  plan.routing.ops = [{ paths: ['(unclosed'] }];
  const errs = compliance.checkPlan(plan, { config, profile: readFix('compliance-profile.json') }).join('\n');
  assert.match(errs, /routing.appsec: a scannerOnly rule matches files by paths or globs only/);
  assert.match(errs, /routing.ops path "\(unclosed" is not a valid regular expression/);
  assert.equal(validate('compliance-plan.schema.json', { ...plan, routing: { appsec: [] } }).valid, false);
  assert.equal(validate('compliance-plan.schema.json', { ...plan, routing: { appsec: { scannerOnly: 'yes' } } }).valid, false);
  const scope = compliance.computeScope({ plan: PLAN(), profile: readFix('compliance-profile.json') });
  const text = compliance.renderAgent({ domain: 'appsec', scope, plan: PLAN(), profile: readFix('compliance-profile.json'), config, runDir: '/r' });
  assert.match(text, /- Imports \(added `import … from` or `require\(\)` of these packages\): child_process,/);
  assert.match(text, /- Scanner only \(no compliance agent when every changed file matches\): `\*\*\/package-lock.json`/);
  assert.match(compliance.renderAgent({ domain: 'logging', scope, plan: PLAN(), profile: readFix('compliance-profile.json'), config, runDir: '/r' }), /- Globs: none\n- Imports .*: logger4node, winston/);
});

/** A run dir with a current scope, for the gate checks. */
function runDir(t) {
  const dir = tmpProject(t);
  write(path.join(dir, 'artifacts', 'compliance-profile.json'), JSON.stringify(readFix('compliance-profile.json')));
  write(path.join(dir, 'artifacts', 'compliance-plan.json'), JSON.stringify(PLAN()));
  const run = compliance.loadRun(dir, { config: orgOf('ISO27001', 'DPDP') });
  assert.deepEqual(run.errors, []);
  write(path.join(dir, 'artifacts', 'compliance-scope.json'), JSON.stringify(run.scope));
  return { dir, scope: run.scope, P: path.join(dir, 'artifacts', 'phase-P1') };
}
const findings = (agent) => JSON.stringify({ phase: 'P1', reviewer: agent, findings: [] });

test('G3: skipped domains need no findings; a routed domain without its findings file fails; dropped tasks do not count', (t) => {
  const { dir, scope, P } = runDir(t);
  const config = orgOf('ISO27001', 'DPDP');
  const g3 = (opts = {}) => compliance.gateErrors(dir, 'G3', { config, phase: 'P1', ...opts });
  // PR mode: T1 changed only the lockfile (every agent skipped); T2 imports logger4node (logging routed).
  const t1 = compliance.route(scope, PLAN(), ['package-lock.json'], {});
  assert.match(compliance.writeRoute(dir, { phase: 'P1', task: 'T1', ...t1 }), /phase-P1\/compliance-route-T1.json$/);
  assert.deepEqual(g3(), []);
  compliance.writeRoute(dir, { phase: 'P1', task: 'T2', ...compliance.route(scope, PLAN(), ['src/jobs/a.ts'], { 'src/jobs/a.ts': "import 'logger4node'" }) });
  assert.deepEqual(g3(), ['compliance-logging findings missing for task T2 (compliance-route-T2.json routes its PR to it)']);
  assert.deepEqual(g3({ dropped: (task) => task === 'T2' }), []);
  write(path.join(P, 'review-findings-compliance-logging-T2.json'), findings('compliance-logging'));
  assert.deepEqual(g3(), []);
  // Phase round: the phase route skips every domain but privacy.
  write(path.join(P, 'review-scope.json'), '{}');
  compliance.writeRoute(dir, { phase: 'P1', ...compliance.route(scope, PLAN(), ['src/teams/a.ts'], {}) });
  assert.deepEqual(g3(), ['compliance-privacy findings missing for P1 (re-run parallel-review with complianceAgents)']);
  write(path.join(P, 'review-findings-compliance-privacy.json'), findings('compliance-privacy'));
  assert.deepEqual(g3(), []);
  // Without a phase route file every domain agent's phase file is needed, as before.
  fs.rmSync(path.join(P, 'compliance-route.json'));
  assert.equal(g3().length, scope.agents.length - 1);
});

test('CLI: compliance route --phase --task writes the route file; skipped domains with reasons; usage errors', (t) => {
  const { root, runId, R, b2a } = start(t, 'schemaVersion: 1\ncompliance: { frameworks: [ISO27001, DPDP] }\n');
  for (const n of ['compliance-profile.json', 'compliance-plan.json']) write(art(R, n), JSON.stringify(readFix(n)));
  assert.equal(b2a('compliance', 'agents', runId).code, 0);
  const git = (...a) => { const r = spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't');
  write(path.join(root, 'README.md'), 'x'); git('add', 'README.md'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'lock');
  write(path.join(root, 'package-lock.json'), '{ "token": 1 }\n'); git('add', 'package-lock.json'); git('commit', '-qm', 'lock');
  git('checkout', '-qb', 'log');
  write(path.join(root, 'src/jobs/sync.ts'), "import { Logger } from 'logger4node';\n"); git('add', 'src'); git('commit', '-qm', 'log');
  const lock = b2a('compliance', 'route', runId, '--base', 'main', '--branch', 'lock', '--phase', 'P1', '--task', 'T1');
  assert.equal(lock.code, 0, lock.stderr);
  assert.deepEqual([lock.json.agents, lock.json.scanner, lock.json.changedFiles], [[], ['trivy'], ['package-lock.json']]);
  const file = JSON.parse(fs.readFileSync(art(R, 'phase-P1/compliance-route-T1.json'), 'utf8'));
  assert.deepEqual([file.phase, file.task, file.base, file.branch, file.skipped.length], ['P1', 'T1', 'main', 'lock', lock.json.skipped.length]);
  const log = b2a('compliance', 'route', runId, '--base', 'lock', '--branch', 'log');
  assert.deepEqual([log.json.agents, log.json.reasons['compliance-logging'], log.json.file], [['compliance-logging'], ['import logger4node'], undefined]);
  assert.equal(b2a('compliance', 'route', runId, '--base', 'main', '--branch', 'log', '--phase', 'P1').code, 64);
  assert.equal(b2a('compliance', 'route', runId, '--base', 'main', '--branch', 'log', '--phase', 'P1', '--task', '../x').code, 64);
});
