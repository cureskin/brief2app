// The retro measures before it proposes (ADR-028): retro inputs from the cost report and the engine reports,
// engine entries with trends, the draft engine-off proposal, retro check and the retro schema. No network, no agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, cli, write, readFix, FIX } from './helpers.mjs';
import { writeJson } from '../lib/util/fsutil.mjs';
import { validate } from '../lib/util/validate.mjs';
import * as rm from '../lib/core/improve/retro-metrics.mjs';

const ORG = 'schemaVersion: 1\norg: acme\n';

function start(t) {
  const root = tmpProject(t);
  write(path.join(root, '.brief2app/org-config.yaml'), ORG);
  const home = path.join(root, '.home');
  fs.mkdirSync(home, { recursive: true });
  const r = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(r.code, 0, r.stderr);
  const env = { HOME: home, B2A_RUNTIME: 'neutral' };
  return { root, home, env, runId: r.json.runId, runDir: r.json.runDir, b2a: (...a) => cli(root, a, env) };
}

/** A run with a ledger, an agent registry and history, a PR tracker and watcher exits. */
function runData({ runDir, runId, b2a }) {
  assert.equal(b2a('budget', 'record', runId, '--role', 'developer', '--model', 'sonnet', '--in', '1000', '--out', '100', '--cache-read', '9000', '--task', 'T1', '--phase', 'P1', '--usd', '1.25').code, 0);
  assert.equal(b2a('agents', 'start', runId, 'T2', '--agent-id', 'a2', '--role', 'brief2app:delivery:integrator', '--phase', 'P1').code, 0);
  assert.equal(b2a('budget', 'record', runId, '--role', 'integrator', '--model', 'sonnet', '--in', '10', '--out', '1', '--agent-id', 'a2', '--usd', '0.75').code, 0);
  assert.equal(b2a('agents', 'stop', runId, '--agent-id', 'a2').code, 0);
  assert.equal(b2a('budget', 'record', runId, '--role', 'code-reviewer', '--model', 'opus', '--in', '10', '--out', '1', '--usd', '2').code, 0);
  writeJson(path.join(runDir, 'artifacts', 'pr-tracker.json'), { prs: { 'acme/api#1': { taskId: 'T1', state: 'merged' }, 'acme/api#2': { taskId: 'T2', state: 'open' } } });
  writeJson(path.join(runDir, 'artifacts', 'pr-watch-state.json'), { exits: { changed: 3, stalled: 1, idle: 0, timeout: 0, lastAt: '2026-12-28T10:00:00.000Z' } });
}

const proposal = (over = {}) => ({ slug: 'cheaper-integration', title: 'perf(integrator): reuse the merged phase build', scope: 'generic', rationale: 'Integration cost more than a developer task.', files: ['agents/delivery/integrator.md'], ...over });

test('retro on a fixture run: proposals cite cost-report.json values; retro check stamps metrics and refuses other values', (t) => {
  const ctx = start(t);
  const { runId, runDir, b2a } = ctx;
  assert.match(b2a('retro', 'inputs', runId).json.missing[0].reason, /no cost report: run "cost report <run>" first/);
  runData(ctx);
  assert.equal(b2a('cost', 'report', runId).code, 0);
  const r = b2a('retro', 'inputs', runId);
  assert.equal(r.code, 0, r.stderr);
  const inputs = JSON.parse(fs.readFileSync(path.join(runDir, 'artifacts', 'retro-inputs.json'), 'utf8'));
  assert.ok(validate('retro-inputs.schema.json', inputs).valid);
  const m = Object.fromEntries(inputs.metrics.map((x) => [x.name, x]));
  assert.deepEqual([m['cost.totalUsd'].value, m['cost.byRole.integrator.usd'].value, m['cost.byModel.opus.usd'].value], [4, 0.75, 2]);
  assert.deepEqual([m['prs.merged'].value, m['prs.runUsdPerMergedPr'].value, m['watcher.wakes'].value, m['watcher.wakes.stalled'].value], [1, 4, 4, 1]);
  assert.equal(m['agentRuns.byRole.integrator'].value, 1);
  assert.equal(m['cost.byTask.T2.usd'].value, 0.75, 'the integrator spend reached T2 through its agent id');
  assert.ok(m['cost.cacheReadShare'].value > 0.8);
  assert.ok(inputs.metrics.every((x) => x.source === 'cost-report.json'));
  assert.equal(inputs.org, 'acme');
  assert.deepEqual(inputs.engines, []);
  assert.match(inputs.enginesReason, /^engine report missing: no engine-report\.json .*engines are required/);
  assert.ok(inputs.missing.some((x) => x.name === 'engine-report.json'), 'a missing engine report is listed as missing, not as a normal skip');
  assert.deepEqual(inputs.draftProposals, []);

  const retroFile = path.join(runDir, 'artifacts', 'retro.json');
  const cite = { name: 'cost.byRole.integrator.usd', value: 0.75, unit: 'usd', source: 'cost-report.json' };
  writeJson(retroFile, { runId, problems: [{ theme: 'integration cost', evidence: ['cost.byRole.integrator.usd'] }], proposals: [
    proposal({ metrics: [cite, { name: 'review.rounds', value: 3, unit: 'count', source: 'review-findings.json' }], expected: 'cost.byRole.integrator.usd down by about a third' }),
    { slug: 'org-note', title: 'chore(org): note the stack', scope: 'org', rationale: 'r', files: ['org-config.yaml'] },
    proposal({ slug: 'unmeasured-fix', unmeasured: true }),
  ] });
  const ok = b2a('retro', 'check', runId);
  assert.equal(ok.code, 0, ok.stdout);
  assert.deepEqual(ok.json.unmeasured, ['org-note', 'unmeasured-fix']);
  assert.match(ok.json.warnings[0], /org-note: unmeasured org proposal/);
  const stamped = JSON.parse(fs.readFileSync(retroFile, 'utf8'));
  assert.equal(stamped.org, 'acme');
  assert.deepEqual(stamped.engines, []);
  assert.ok(stamped.metrics.some((x) => x.name === 'cost.totalUsd' && x.value === 4));
  assert.ok(validate('retro.schema.json', stamped).valid);

  // A cited value that differs from the inputs, or a metric the inputs lack, is refused; retro.json is left as is.
  writeJson(retroFile, { runId, problems: [], proposals: [proposal({ metrics: [{ ...cite, value: 0.5 }, { name: 'cost.byRole.nobody.usd', value: 1, unit: 'usd', source: 'cost-report.json' }, { ...cite, source: 'engine-report.json' }], expected: 'down' })] });
  const bad = b2a('retro', 'check', runId);
  assert.equal(bad.code, 1);
  assert.match(bad.json.errors.join('\n'), /is 0\.75 in retro-inputs\.json, not 0\.5/);
  assert.match(bad.json.errors.join('\n'), /cost\.byRole\.nobody\.usd is not in retro-inputs\.json/);
  assert.match(bad.json.errors.join('\n'), /comes from cost-report\.json, not engine-report\.json/);
  assert.equal(JSON.parse(fs.readFileSync(retroFile, 'utf8')).org, undefined, 'not stamped when invalid');

  // A generic proposal without metrics fails, unless flagged unmeasured.
  writeJson(retroFile, { runId, problems: [], proposals: [proposal()] });
  const generic = b2a('retro', 'check', runId);
  assert.equal(generic.code, 1);
  assert.match(generic.json.errors.join('\n'), /needs metrics/);
  assert.equal(b2a('retro', 'show', runId).code, 64);
});

test('retro inputs without a cost report: the gap is recorded, not guessed; retro check needs the inputs', (t) => {
  const { runId, runDir, b2a } = start(t);
  writeJson(path.join(runDir, 'artifacts', 'retro.json'), { runId, problems: [], proposals: [] });
  assert.match(b2a('retro', 'check', runId).stderr, /retro-inputs\.json missing/);
  const r = b2a('retro', 'inputs', runId);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json.missing.map((x) => x.name), ['cost-report.json', 'engine-report.json']);
  assert.equal(r.json.metrics, 0);
});

/** An engine report with codegraph's impact section: only contradictions, nothing added. */
function contradictingReport() {
  const rep = readFix('engine-report.json');
  const s = rep.engines[1].callSites.impact;
  s.added = { count: 0, examples: [] };
  s.confirmed = { count: 0, examples: [] };
  s.contradicted = { count: 4, examples: s.contradicted.examples };
  return rep;
}

test('engines: one entry per engine with counts, time and cost; an engine that only contradicts gets a plugin proposal, never an off switch', (t) => {
  const ctx = start(t);
  const { runId, runDir, b2a } = ctx;
  runData(ctx);
  assert.equal(b2a('cost', 'report', runId).code, 0);
  writeJson(path.join(runDir, 'artifacts', 'engine-report.json'), contradictingReport());
  const r = b2a('retro', 'inputs', runId);
  assert.equal(r.code, 0, r.stderr);
  const inputs = JSON.parse(fs.readFileSync(path.join(runDir, 'artifacts', 'retro-inputs.json'), 'utf8'));
  const cg = inputs.engines.find((e) => e.id === 'codegraph');
  assert.deepEqual({ status: cg.status, added: cg.added, confirmed: cg.confirmed, contradicted: cg.contradicted, timeMs: cg.timeMs, costUsd: cg.costUsd, trend: cg.trend },
    { status: 'ran', added: 0, confirmed: 0, contradicted: 4, timeMs: 43560, costUsd: 0.41, trend: null });
  const cbm = inputs.engines.find((e) => e.id === 'codebase-memory-mcp');
  assert.deepEqual([cbm.status, cbm.added], ['skipped', 0]);
  assert.match(cbm.reason, /not installed/);
  assert.equal(inputs.enginesReason, undefined);
  const [draft] = inputs.draftProposals;
  assert.equal(inputs.draftProposals.length, 1, 'no proposal for the skipped engine');
  assert.deepEqual([draft.slug, draft.scope, draft.configChange, draft.files], ['engine-codegraph-contradicts', 'generic', undefined, ['lib/infra/engines/codegraph.mjs', 'lib/infra/tools.mjs', 'defaults/engines/codegraph/package-lock.json']]);
  assert.match(draft.title, /^fix\(engines\): investigate why codegraph only contradicted the scripts$/);
  assert.match(draft.rationale, /adapter and its output parser .* or bump the pin/);
  assert.ok(validate('retro.schema.json', { runId, problems: [], proposals: [draft] }).valid, 'a measured generic proposal');
  assert.deepEqual(draft.metrics.map((x) => [x.name, x.value, x.source]), [
    ['engines.codegraph.added', 0, 'engine-report.json'], ['engines.codegraph.contradicted', 4, 'engine-report.json'],
    ['engines.codegraph.timeMs', 43560, 'engine-report.json'], ['engines.codegraph.costUsd', 0.41, 'engine-report.json'],
  ]);
  assert.ok(inputs.metrics.some((x) => x.name === 'engines.codegraph.contradicted' && x.value === 4));

  // The retro must keep the draft; with it, the check passes and the engines are stamped.
  const retroFile = path.join(runDir, 'artifacts', 'retro.json');
  writeJson(retroFile, { runId, problems: [], proposals: [] });
  const missing = b2a('retro', 'check', runId);
  assert.equal(missing.code, 1);
  assert.match(missing.json.errors[0], /draft engine proposal engine-codegraph-contradicts .* is missing/);
  writeJson(retroFile, { runId, problems: [], proposals: [draft] });
  assert.equal(b2a('retro', 'check', runId).code, 0);
  const stamped = JSON.parse(fs.readFileSync(retroFile, 'utf8'));
  assert.deepEqual(stamped.engines.map((e) => e.id), ['codebase-memory-mcp', 'codegraph']);
  assert.equal(stamped.enginesReason, undefined);

  // Engines are required (ADR-030): the retro never proposes turning one off, by configChange or by patch.
  const off = { slug: 'codegraph-off', title: 'chore(config): turn off the impact engine', scope: 'org', rationale: 'r', files: ['org-config.yaml'], configChange: { key: 'engines.impact', value: 'off' } };
  const offPatch = { slug: 'codegraph-off-patch', title: 'chore(config): quieter impact', scope: 'org', rationale: 'r', files: ['org-config.yaml'], patch: '--- a/org-config.yaml\n+++ b/org-config.yaml\n@@ -1 +1,3 @@\n schemaVersion: 1\n+engines:\n+  impact: off\n' };
  const offCheck = b2a('retro', 'check', runId);
  writeJson(retroFile, { runId, problems: [], proposals: [draft, off, offPatch] });
  const refused = b2a('retro', 'check', runId);
  assert.equal(offCheck.code, 0);
  assert.equal(refused.code, 1);
  assert.deepEqual(refused.json.errors.map((e) => e.split(':')[0]), ['codegraph-off', 'codegraph-off-patch']);
  assert.match(refused.json.errors[0], /never proposes turning a code-graph engine off/);
  // A proposal that makes an engine required is allowed (it matches the human decision).
  writeJson(retroFile, { runId, problems: [], proposals: [draft, { slug: 'require-codegraph', title: 'chore(config): make the codegraph engine required', scope: 'org', rationale: 'r', files: ['org-config.yaml'] }] });
  assert.equal(b2a('retro', 'check', runId).code, 0);

  // Saved, the retro becomes the trend of the next run of the same org.
  writeJson(retroFile, { runId, problems: [], proposals: [draft] });
  assert.equal(b2a('retro', 'check', runId).code, 0);
  assert.equal(b2a('improve', 'save-local', runId).code, 0);
  const next = start(t);
  write(path.join(next.root, '.brief2app/org-config.yaml'), ORG);
  const r2 = cli(next.root, ['retro', 'inputs', next.runId], { ...next.env, HOME: ctx.home });
  assert.equal(r2.code, 0, r2.stderr);
  writeJson(path.join(next.runDir, 'artifacts', 'engine-report.json'), readFix('engine-report.json'));
  cli(next.root, ['cost', 'report', next.runId], next.env);
  cli(next.root, ['retro', 'inputs', next.runId], { ...next.env, HOME: ctx.home });
  const later = JSON.parse(fs.readFileSync(path.join(next.runDir, 'artifacts', 'retro-inputs.json'), 'utf8'));
  assert.deepEqual(later.engines.find((e) => e.id === 'codegraph').trend, { runs: 1, added: 0, confirmed: 0, contradicted: 4, costUsd: 0.41 });
  assert.equal(later.sources.previousRetros, 1);
  assert.deepEqual(later.draftProposals, [], 'codegraph added items this time: no proposal');
  assert.deepEqual(later.metrics.find((x) => x.name === 'engines.codegraph.contradicted').previous, [4]);
});

test('engine entries sum the run (impact) and onboarding (systemMap, flows) reports; trends compare the same org only', () => {
  const run = readFix('engine-report.json');
  const onboarding = { version: 1, scope: { kind: 'onboarding', id: 'shop' }, generatedAt: '2026-12-28T10:00:00.000Z', engines: [
    { id: 'codebase-memory-mcp', version: '0.13.0', status: 'ran', callSites: { systemMap: { ...run.engines[1].callSites.impact, cost: null } } },
    { id: 'codegraph', version: '1.6.7', status: 'ran', callSites: { flows: { ...run.engines[1].callSites.impact, status: 'failed', reason: 'boom' } } },
  ] };
  const entries = rm.engineEntries([{ scope: 'run', report: run }, { scope: 'onboarding', report: onboarding }]);
  const cbm = entries.find((e) => e.id === 'codebase-memory-mcp');
  assert.deepEqual([cbm.status, cbm.added, cbm.costUsd, cbm.reason, cbm.callSites.map((c) => `${c.scope}:${c.callSite}:${c.status}`)], ['ran', 2, null, undefined, ['run:systemMap:skipped', 'onboarding:systemMap:ran']]);
  const cg = entries.find((e) => e.id === 'codegraph');
  assert.deepEqual([cg.added, cg.contradicted, cg.callSites.length], [2, 1, 2], 'the failed flows section counts nothing');
  assert.ok(validate('retro-inputs.schema.json', rm.buildInputs({ runId: 'r', engineReports: [{ scope: 'run', file: 'x', report: run }, { scope: 'onboarding', file: 'y', report: onboarding }] })).valid);
  assert.deepEqual(rm.engineMetrics([{ ...cbm }]).map((x) => x.name), ['engines.codebase-memory-mcp.added', 'engines.codebase-memory-mcp.confirmed', 'engines.codebase-memory-mcp.contradicted', 'engines.codebase-memory-mcp.timeMs']);

  const prev = [{ org: 'acme', engines: [{ id: 'codegraph', status: 'ran', added: 2, confirmed: 2, contradicted: 0, costUsd: 0.2 }, { id: 'codegraph', status: 'ran', added: 4, confirmed: 0, contradicted: 2, costUsd: null }] }, { org: 'other', engines: [{ id: 'codegraph', status: 'ran', added: 100 }] }, { org: 'acme', engines: [{ id: 'codegraph', status: 'skipped' }] }];
  assert.deepEqual(rm.engineTrend(cg, prev, 'acme'), { runs: 2, added: 3, confirmed: 1, contradicted: 1, costUsd: 0.2 });
  assert.equal(rm.engineTrend(cg, prev, 'nobody'), null);
  assert.equal(rm.engineKey('codegraph'), 'impact');
  assert.equal(rm.engineKey('codebase-memory-mcp'), 'systemMap');
  assert.equal(rm.engineKey('other'), null);
  assert.deepEqual(rm.engineProposals([{ id: 'other', status: 'ran', added: 0, contradicted: 2 }]), []);
  const empty = rm.buildInputs({ runId: 'r', engineReports: [{ scope: 'run', file: 'x', report: { version: 1, engines: [] } }] });
  assert.equal(empty.enginesReason, 'engine report missing: the engine reports list no engine');
  assert.equal(rm.turnsEngineOff({ title: 'x', rationale: 'set engines.systemMap: off', files: [] }), true);
  assert.equal(rm.turnsEngineOff({ title: 'x', rationale: 'engines.impact stays auto', files: [], configChange: { key: 'engines.impact', value: 'auto' } }), false);
  assert.deepEqual(rm.costMetrics(null), []);
});

test('engineReportFiles: the run report, and the onboarding report in existing-project mode', (t) => {
  const root = tmpProject(t);
  const runDir = path.join(root, 'run');
  const onb = path.join(root, 'onb');
  writeJson(path.join(onb, 'engine-report.json'), readFix('engine-report.json'));
  assert.deepEqual(rm.engineReportFiles(runDir, null).map((x) => [x.scope, x.report]), [['run', null]]);
  const both = rm.engineReportFiles(runDir, onb);
  assert.deepEqual(both.map((x) => [x.scope, Boolean(x.report)]), [['run', false], ['onboarding', true]]);
  assert.equal(both[1].file, path.join(onb, 'engine-report.json'));
});

test('retro schema: a generic proposal needs metrics and an expected change unless flagged unmeasured; org proposals may be unmeasured', () => {
  const metric = { name: 'cost.totalUsd', value: 4, unit: 'usd', source: 'cost-report.json' };
  const v = (p) => validate('retro.schema.json', { runId: 'r', problems: [], proposals: [p] }).valid;
  assert.equal(v(proposal()), false, 'generic without metrics');
  assert.equal(v(proposal({ metrics: [], expected: 'x' })), false, 'an empty metrics list is not a measurement');
  assert.equal(v(proposal({ metrics: [metric] })), false, 'metrics need the expected change');
  assert.equal(v(proposal({ metrics: [metric], expected: 'cost.totalUsd down 10%' })), true);
  assert.equal(v(proposal({ unmeasured: true })), true);
  assert.equal(v(proposal({ unmeasured: false })), false);
  assert.equal(v(proposal({ scope: 'org' })), true);
  assert.equal(v(proposal({ metrics: [{ ...metric, source: 'my-notes.txt' }], expected: 'x' })), false, 'sources are run files');
  assert.equal(v(proposal({ metrics: [{ ...metric, value: '4' }], expected: 'x' })), false, 'values are numbers');
  assert.equal(validate('retro.schema.json', { runId: 'r', problems: [], proposals: [], engines: [], enginesReason: 'none', org: null, metrics: [metric] }).valid, true);
});
