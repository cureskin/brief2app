// CLI of the optional code-graph engines (ADR-029): `engines status`, `engines report`, and the engines inside
// `onboard system-index` and `impact analyze`. The engines are fake node scripts on a PATH holding only node and
// git, answering with the synthetic JSON of test/fixtures/engines and logging every spawn's argv and env.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tmpProject, write, cli, FIX } from './helpers.mjs';
import { git, commit, identityIn, put, json } from './onboard-helpers.mjs';
import { scriptWorkspace } from './script-fixtures.mjs';
import { onPath } from '../lib/tools.mjs';
import { validate } from '../lib/validate.mjs';

const FAKE_CBM = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_ENGINE_LOG, JSON.stringify({ bin: 'cbm', a, cache: process.env.CBM_CACHE_DIR, cwd: process.cwd() }) + '\\n');
if (a[0] === '--version') { process.stdout.write('codebase-memory-mcp ' + (process.env.FAKE_CBM_VERSION || '0.13.0') + '\\n'); process.exit(0); }
const args = JSON.parse(fs.readFileSync(a[a.indexOf('--args-file') + 1], 'utf8'));
if (a[2] === 'index_repository') {
  fs.mkdirSync(process.env.CBM_CACHE_DIR, { recursive: true });
  fs.writeFileSync(path.join(process.env.CBM_CACHE_DIR, args.name + (args.mode ? '.cross' : '.db')), 'x'.repeat(10));
  process.stdout.write(JSON.stringify({ project: args.name })); process.exit(0);
}
const fix = JSON.parse(fs.readFileSync(process.env.FAKE_CBM_FIXTURE, 'utf8'));
const p = fix[args.project] || {};
process.stdout.write(JSON.stringify(args.query.includes('CROSS_HTTP_CALLS') ? p.crossLinks || { rows: [] } : p.routes || { rows: [] }));
`;

const FAKE_CG = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_ENGINE_LOG, JSON.stringify({ bin: 'codegraph', a, telemetry: process.env.CODEGRAPH_TELEMETRY, dnt: process.env.DO_NOT_TRACK, cwd: process.cwd() }) + '\\n');
const out = (x) => { process.stdout.write(typeof x === 'string' ? x : JSON.stringify(x)); process.exit(0); };
if (a[0] === 'version') out((process.env.FAKE_CG_VERSION || '1.6.7') + '\\n');
if (a[0] === 'init') { fs.mkdirSync(path.join(a[1], '.codegraph'), { recursive: true }); fs.writeFileSync(path.join(a[1], '.codegraph', 'codegraph.db'), 'y'.repeat(20)); out('Indexed'); }
const impact = JSON.parse(fs.readFileSync(process.env.FAKE_CG_IMPACT, 'utf8'));
const flows = JSON.parse(fs.readFileSync(process.env.FAKE_CG_FLOWS, 'utf8'));
if (a[0] === 'affected') out(impact.affected);
if (a[0] === 'impact') out(impact.impact[a[1]] || 'Symbol not found');
if (a[0] === 'query') out(flows.query);
if (a[0] === 'callees') out(flows.callees[a[1]] || { callees: [] });
if (a[0] === 'callers') out(flows.callers[a[1]] || { callers: [] });
process.exit(3);
`;

/** A PATH with only node and git, plus the given fake engines. */
function enginePath(root, { cbm = false, cg = false } = {}) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'b2a-engines-path-'));
  fs.symlinkSync(process.execPath, path.join(dir, 'node'));
  fs.symlinkSync(onPath('git'), path.join(dir, 'git'));
  if (onPath('tar')) fs.symlinkSync(onPath('tar'), path.join(dir, 'tar'));
  if (cbm) { fs.writeFileSync(path.join(dir, 'codebase-memory-mcp'), FAKE_CBM, { mode: 0o755 }); }
  if (cg) { fs.writeFileSync(path.join(dir, 'codegraph'), FAKE_CG, { mode: 0o755 }); }
  return dir;
}

function envFor(root, binDir, extra = {}) {
  return {
    PATH: binDir, B2A_DATA_DIR: path.join(root, '.plugin-data'), CLAUDE_PLUGIN_DATA: '', FAKE_ENGINE_LOG: path.join(root, 'engine-log.jsonl'),
    FAKE_CBM_FIXTURE: path.join(FIX, 'engines', 'cbm-system-map.json'), FAKE_CG_IMPACT: path.join(FIX, 'engines', 'codegraph-impact.json'), FAKE_CG_FLOWS: path.join(FIX, 'engines', 'codegraph-flows.json'),
    ...extra,
  };
}

const spawns = (root) => (fs.existsSync(path.join(root, 'engine-log.jsonl')) ? fs.readFileSync(path.join(root, 'engine-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

test('engines status: skipped when not installed, ready at the pinned version, unavailable on a mismatch, off by config; config accepts only the known engines', (t) => {
  const root = tmpProject(t);
  const none = cli(root, ['engines', 'status'], envFor(root, enginePath(root)));
  assert.equal(none.code, 0, none.stderr);
  assert.deepEqual(none.json.engines.map((e) => [e.key, e.setting, e.id, e.pinned, e.status]), [['engines.systemMap', 'auto', 'codebase-memory-mcp', '0.13.0', 'skipped'], ['engines.impact', 'auto', 'codegraph', '1.6.7', 'skipped']]);
  assert.match(none.json.engines[1].reason, /not installed \(codegraph: .*not on PATH\)/);
  assert.deepEqual(none.json.engines[1].env, { CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_PROMPT_HOOK: '1' });
  assert.equal(none.json.dataDir, path.join(root, '.plugin-data', 'engines'));
  const bin = enginePath(root, { cbm: true, cg: true });
  const some = cli(root, ['engines', 'status', '--repo', '.'], envFor(root, bin, { FAKE_CBM_VERSION: '0.12.0' }));
  assert.deepEqual(some.json.engines.map((e) => [e.status, e.found ?? null, e.reason ?? null]), [['unavailable', '0.12.0', 'version mismatch: found 0.12.0, pinned 0.13.0'], ['ready', null, null]]);
  assert.ok(spawns(root).filter((s) => s.bin === 'codegraph').every((s) => s.telemetry === '0' && s.dnt === '1'));
  write(path.join(root, '.brief2app', 'org-config.yaml'), 'schemaVersion: 1\nengines: { systemMap: codebase-memory-mcp, impact: off }\n');
  const off = cli(root, ['engines', 'status'], envFor(root, enginePath(root)));
  assert.deepEqual(off.json.engines.map((e) => [e.setting, e.status]), [['codebase-memory-mcp', 'unavailable'], ['off', 'off']]);
  write(path.join(root, '.brief2app', 'org-config.yaml'), 'schemaVersion: 1\nengines: { impact: serena }\n');
  assert.match(cli(root, ['engines', 'status'], envFor(root, enginePath(root))).stderr, /config error: [\s\S]*\/engines\/impact: must be equal to one of the allowed values \(allowed: auto, off, codegraph\)/);
  assert.match(cli(root, ['engines', 'nope']).stderr, /usage: engines status/);
  assert.match(cli(root, ['engines', 'report']).stderr, /usage: engines status/);
  assert.match(cli(root, ['engines', 'report', '--project', 'shop']).stderr, /no engine report at .*onboarding.shop.engine-report.json/);
});

test('CLI: onboard system-index and impact analyze with fake engines write tagged outputs and engine reports; repos stay clean; engines report joins the ledger', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  const bin = enginePath(root, { cbm: true, cg: true });
  const env = envFor(root, bin);
  const b2a = (...a) => cli(root, a, env);
  write(path.join(root, '.brief2app', 'org-config.yaml'), `schemaVersion: 1\nprojects:\n  shop:\n    repos: [api, client, web]\n    approvers: [${JSON.stringify(identityIn(root))}]\n`);
  assert.equal(b2a('onboard', 'init', '--project', 'shop').code, 0);
  assert.equal(b2a('onboard', 'snapshot', 'shop').code, 0);
  assert.equal(b2a('onboard', 'facts', 'shop').code, 0);
  const idx = b2a('onboard', 'system-index', 'shop');
  assert.equal(idx.code, 0, idx.stderr);
  assert.deepEqual(idx.json.engines, [{ id: 'codebase-memory-mcp', version: '0.13.0', status: 'ran' }, { id: 'codegraph', version: '1.6.7', status: 'ran' }]);
  assert.deepEqual([idx.json.counts.routes, idx.json.counts.uiFlows, idx.json.counts.engineConflicts], [2, 2, 1]);
  const onboardingReport = path.join(root, '.brief2app', 'onboarding', 'shop', 'engine-report.json');
  assert.equal(idx.json.engineReport, onboardingReport);
  const rep = json(onboardingReport);
  assert.deepEqual(validate('engine-report.schema.json', rep).errors, []);
  assert.deepEqual(rep.engines.map((e) => [e.id, e.status, Object.keys(e.callSites)]), [['codebase-memory-mcp', 'ran', ['systemMap']], ['codegraph', 'ran', ['flows']]]);
  assert.deepEqual([rep.engines[0].callSites.systemMap.added.count, rep.engines[0].callSites.systemMap.confirmed.count, rep.engines[0].callSites.systemMap.contradicted.count], [2, 3, 1]);
  assert.match(rep.engines[0].callSites.systemMap.costReason, /no cost ledger/);
  const P = path.join(root, '.brief2app', 'projects', 'shop');
  const sm = json(path.join(P, 'system-map.json'));
  assert.ok(sm.calls.every((c) => c.source === 'both'));
  assert.equal(json(path.join(P, 'system-index.json')).uiFlows[0].source, 'engine'); // no mapped flows yet
  // Indexes are outside the repos: every repo's git status stays clean; codegraph telemetry is off on every spawn.
  for (const r of ['api', 'client', 'web']) assert.equal(git(path.join(root, r), 'status', '--porcelain'), '', r);
  const log = spawns(root);
  assert.ok(log.filter((s) => s.bin === 'codegraph').length >= 4);
  assert.ok(log.filter((s) => s.bin === 'codegraph').every((s) => s.telemetry === '0' && s.dnt === '1'));
  assert.ok(log.filter((s) => s.bin === 'cbm' && s.a[0] === 'cli').every((s) => s.cache === path.join(root, '.plugin-data', 'engines', 'codebase-memory-mcp')));
  assert.equal(b2a('engines', 'report', '--project', 'shop').json.engines.length, 2);

  // The reader and mapper parts of the profile, then G0 (the standalone impact needs the approved manifest).
  const smMapped = { ...sm, flows: [{ id: 'FLOW-001', name: 'Checkout', entryPoints: ['web:src/checkout/summary.tsx'], paths: ['web:src/checkout/**'], tests: [] }] };
  put(path.join(P, 'system-map.json'), smMapped);
  for (const r of ['api', 'client', 'web']) {
    const seed = json(path.join(root, '.brief2app', 'onboarding', 'shop', 'facts', `${r}.json`)).repoMap;
    put(path.join(P, `repo-map-${r}.json`), { version: 1, ...seed, defaultBranch: 'main', purpose: `${r} of the shop`, conventions: { repo: { layout: 'src/<feature>' } }, orgConfigGaps: [], testBaseline: { recordedAt: '2026-12-27T00:00:00Z', knownLocalFailures: [] }, flakyTests: [] });
    write(path.join(P, 'rules', r, 'AGENTS.md'), `# ${r}\n`);
    const rec = b2a('onboard', 'record-repo', 'shop', r);
    assert.equal(rec.code, 0, rec.stderr);
  }
  for (const s of ['read-repos', 'system-map', 'decisions', 'agents', 'smoke']) b2a('onboard', 'step', 'shop', s, 'done');
  b2a('onboard', 'step', 'shop', 'compliance', 'skipped');
  for (const r of ['api', 'client', 'web']) b2a('onboard', 'smoke', 'shop', r, '--status', 'passed');
  assert.equal(b2a('onboard', 'agents', 'shop').code, 0);
  assert.equal(b2a('onboard', 'gate', 'shop').code, 0);
  assert.equal(b2a('onboard', 'approve', 'shop').code, 0);
  // impact analyze without a run: the engine report goes next to --out.
  const api = path.join(root, 'api');
  git(api, 'checkout', '-q', '-b', 'feature');
  commit(api, { 'src/orders/service.ts': 'export function total(a: number) { return a * 3; }\n' });
  git(api, 'checkout', '-q', 'main');
  const out = path.join(root, 'trial', 'impact.json');
  const an = b2a('impact', 'analyze', '--profile-dir', P, '--base', 'main', '--head', 'feature', '--out', out);
  assert.equal(an.code, 0, an.stderr);
  assert.deepEqual(an.json.engines, [{ id: 'codegraph', version: '1.6.7', status: 'ran' }]);
  assert.equal(an.json.engineReport, path.join(root, 'trial', 'engine-report.json'));
  const impactReport = json(out);
  assert.ok(impactReport.analysis.engineTests.some((x) => x.source === 'engine'));
  const standalone = b2a('engines', 'report', '--file', path.join('trial', 'engine-report.json'), '--ledger', path.join(FIX, 'engines', 'missing.jsonl'));
  assert.deepEqual([standalone.json.scope, standalone.json.engines[0].callSites.impact.base], [{ kind: 'standalone', id: 'shop' }, 'main']);
  assert.equal(git(api, 'status', '--porcelain'), '');
  // Printing to stdout writes no engine report.
  const printed = b2a('impact', 'analyze', '--profile-dir', P, '--base', 'main', '--head', 'feature');
  assert.equal(printed.json.analysis.engines[0].status, 'ran');

  // With a run: R/artifacts/engine-report.json, and engines report joins the run's ledger on every read.
  const run = b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop');
  assert.equal(run.code, 0, run.stderr);
  const { runId, runDir } = run.json;
  assert.match(b2a('engines', 'report', runId).stderr, /no engine report/);
  const ran = b2a('impact', 'analyze', runId, '--base', 'main', '--head', 'feature');
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(ran.json.engineReport, path.join(runDir, 'artifacts', 'engine-report.json'));
  assert.match(json(ran.json.engineReport).engines[0].callSites.impact.costReason, /no cost ledger/); // the run has no ledger.jsonl yet
  fs.appendFileSync(path.join(runDir, 'ledger.jsonl'), `${JSON.stringify({ timestamp: '2026-12-28T00:00:00Z', role: 'impact-analyst', model: 'opus', taskId: 'impact', inputTokens: 1000, outputTokens: 0, usd: 1 })}\n`);
  const joined = b2a('engines', 'report', runId);
  assert.equal(joined.code, 0, joined.stderr);
  const cost = joined.json.engines[0].callSites.impact.cost;
  assert.deepEqual([cost.entries, cost.byTask[0].role, cost.byTask[0].taskId], [1, 'impact-analyst', 'impact']);
  assert.deepEqual(validate('engine-report.schema.json', json(path.join(runDir, 'artifacts', 'engine-report.json'))).errors, []);
});
