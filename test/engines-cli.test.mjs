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
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { onPath, ENGINE_ENV } from '../lib/infra/tools.mjs';
import { platformKey, MARKER } from '../lib/infra/engines/install.mjs';
import { validate } from '../lib/util/validate.mjs';

const FAKE_CBM = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_ENGINE_LOG, JSON.stringify({ bin: 'cbm', a, cache: process.env.CBM_CACHE_DIR, cwd: process.cwd() }) + '\\n');
if (a[0] === '--version') { process.stdout.write('codebase-memory-mcp ' + (process.env.FAKE_CBM_VERSION || '0.13.0') + '\\n'); process.exit(0); }
const args = JSON.parse(fs.readFileSync(a[a.indexOf('--args-file') + 1], 'utf8'));
if (a[2] === 'index_repository') {
  if (process.env.FAKE_CBM_FAIL) { process.stderr.write('index broke\\n'); process.exit(2); }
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
fs.appendFileSync(process.env.FAKE_ENGINE_LOG, JSON.stringify({ bin: 'codegraph', a, telemetry: process.env.CODEGRAPH_TELEMETRY, dnt: process.env.DO_NOT_TRACK, noDownload: process.env.CODEGRAPH_NO_DOWNLOAD, noUpdate: process.env.CODEGRAPH_NO_UPDATE_CHECK, cwd: process.cwd() }) + '\\n');
const out = (x) => { process.stdout.write(typeof x === 'string' ? x : JSON.stringify(x)); process.exit(0); };
if (a[0] === 'version') out((process.env.FAKE_CG_VERSION || '1.6.7') + '\\n');
if (a[0] === 'init' && process.env.FAKE_CG_FAIL) { process.stderr.write('init broke\\n'); process.exit(2); }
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

// npm for the installer: `ci` writes node_modules from the lockfile (the codegraph bundle's launcher is the fake
// codegraph), `view` answers FAKE_NPM_LATEST. gh: `api .../releases/latest` answers FAKE_GH_LATEST.
const FAKE_NPM = `#!/usr/bin/env node
const fs = require('fs'); const path = require('path');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_ENGINE_LOG, JSON.stringify({ bin: 'npm', a, ignoreScripts: process.env.npm_config_ignore_scripts, cwd: process.cwd() }) + '\\n');
if (a[0] === 'view') { if (process.env.FAKE_NPM_LATEST) { process.stdout.write(process.env.FAKE_NPM_LATEST + '\\n'); process.exit(0); } process.stderr.write('npm ERR! code ENOTFOUND\\n'); process.exit(1); }
if (a[0] !== 'ci') process.exit(2);
if (process.env.FAKE_NPM_FAIL) { process.stderr.write('npm ERR! code ' + process.env.FAKE_NPM_FAIL + '\\n'); process.exit(1); }
const lock = JSON.parse(fs.readFileSync('package-lock.json', 'utf8'));
for (const k of Object.keys(lock.packages).filter(Boolean)) {
  fs.mkdirSync(k, { recursive: true });
  fs.writeFileSync(path.join(k, 'package.json'), JSON.stringify({ version: lock.packages[k].version }));
  if (/codegraph-/.test(k)) { fs.mkdirSync(path.join(k, 'bin')); fs.copyFileSync(process.env.FAKE_CG_BUNDLE, path.join(k, 'bin', 'codegraph')); fs.chmodSync(path.join(k, 'bin', 'codegraph'), 0o755); }
}
`;
const FAKE_GH = `#!/usr/bin/env node
require('fs').appendFileSync(process.env.FAKE_ENGINE_LOG, JSON.stringify({ bin: 'gh', a: process.argv.slice(2) }) + '\\n');
if (process.env.FAKE_GH_LATEST) { process.stdout.write(process.env.FAKE_GH_LATEST + '\\n'); process.exit(0); }
process.stderr.write('error connecting to api.github.com\\n'); process.exit(1);
`;

/** A PATH with only node and git (and tar), plus the given fakes. A PATH codegraph logs itself as `path-codegraph`. */
function enginePath(root, { cbm = false, cg = false, npm = false, gh = false, cgName = 'codegraph' } = {}) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'b2a-engines-path-'));
  fs.symlinkSync(process.execPath, path.join(dir, 'node'));
  fs.symlinkSync(onPath('git'), path.join(dir, 'git'));
  if (onPath('tar')) fs.symlinkSync(onPath('tar'), path.join(dir, 'tar'));
  if (cbm) { fs.writeFileSync(path.join(dir, 'codebase-memory-mcp'), FAKE_CBM, { mode: 0o755 }); }
  if (cg) { fs.writeFileSync(path.join(dir, 'codegraph'), FAKE_CG.replace("bin: 'codegraph'", `bin: '${cgName}'`), { mode: 0o755 }); }
  if (npm) fs.writeFileSync(path.join(dir, 'npm'), FAKE_NPM, { mode: 0o755 });
  if (gh) fs.writeFileSync(path.join(dir, 'gh'), FAKE_GH, { mode: 0o755 });
  return dir;
}

/**
 * Local pins for the installer (B2A_ENGINES_PINS): a codebase-memory-mcp release archive built here (its sha256
 * pinned, served from a file path, no network) and a codegraph lockfile installed by the fake npm. Returns the env.
 */
function localPins(root, { badSha = false } = {}) {
  const plat = platformKey();
  const src = path.join(root, 'engine-src');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'codebase-memory-mcp'), FAKE_CBM, { mode: 0o755 });
  const archive = path.join(root, 'engine-src.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', src, 'codebase-memory-mcp']);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  const bundle = path.join(root, 'engine-src', 'codegraph-bundle');
  fs.writeFileSync(bundle, FAKE_CG, { mode: 0o755 });
  const lock = path.join(root, 'engine-lock');
  const pkg = '@colbymchenry/codegraph';
  const entry = { version: '1.6.7', resolved: `file:${path.join(root, 'x.tgz')}`, integrity: 'sha512-AAAA' };
  write(path.join(lock, 'package.json'), JSON.stringify({ name: 'b2a-engine-codegraph', private: true, dependencies: { [pkg]: '1.6.7' } }));
  write(path.join(lock, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: { [pkg]: '1.6.7' } }, [`node_modules/${pkg}`]: entry, [`node_modules/${pkg}-${plat}`]: entry } }));
  const pins = write(path.join(root, `pins${badSha ? '-bad' : ''}.json`), JSON.stringify({
    'codebase-memory-mcp': { assets: { [plat]: { file: 'cbm.tar.gz', sha256: badSha ? '0'.repeat(64) : sha, url: archive } } },
    codegraph: { lock, platforms: [plat] },
  }));
  return { B2A_ENGINES_PINS: pins, B2A_ENGINES_OFFLINE: '', FAKE_CG_BUNDLE: bundle };
}

function envFor(root, binDir, extra = {}) {
  return {
    PATH: binDir, B2A_DATA_DIR: path.join(root, '.plugin-data'), CLAUDE_PLUGIN_DATA: '', FAKE_ENGINE_LOG: path.join(root, 'engine-log.jsonl'),
    FAKE_CBM_FIXTURE: path.join(FIX, 'engines', 'cbm-system-map.json'), FAKE_CG_IMPACT: path.join(FIX, 'engines', 'codegraph-impact.json'), FAKE_CG_FLOWS: path.join(FIX, 'engines', 'codegraph-flows.json'),
    ...extra,
  };
}

const spawns = (root) => (fs.existsSync(path.join(root, 'engine-log.jsonl')) ? fs.readFileSync(path.join(root, 'engine-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);

test('engines status: unavailable when not installed (required), ready at the pinned version, unavailable on a mismatch, off by config; config accepts only the known engines', (t) => {
  const root = tmpProject(t);
  const none = cli(root, ['engines', 'status'], envFor(root, enginePath(root)));
  assert.equal(none.code, 0, none.stderr);
  assert.deepEqual(none.json.engines.map((e) => [e.key, e.setting, e.id, e.pinned, e.status, e.installed]), [['engines.systemMap', 'auto', 'codebase-memory-mcp', '0.13.0', 'unavailable', null], ['engines.impact', 'auto', 'codegraph', '1.6.7', 'unavailable', null]]);
  assert.match(none.json.engines[1].reason, /not installed \(codegraph: .*not on PATH\)/);
  assert.deepEqual(none.json.engines[1].env, ENGINE_ENV.codegraph);
  assert.match(none.json.note, /required and installed by brief2app/);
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
  assert.match(cli(root, ['engines', 'nope']).stderr, /usage: engines install/);
  assert.match(cli(root, ['engines', 'report']).stderr, /usage: engines install/);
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
  assert.ok(log.filter((s) => s.bin === 'cbm' && s.a[0] === 'cli').every((s) => s.cache === path.join(root, '.plugin-data', 'engines', 'codebase-memory-mcp', 'index')));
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
  // init-run --project installs the engines first; offline, the pinned PATH copies are the fallback, with a warning.
  assert.deepEqual(run.json.engineInstall.map((e) => [e.id, e.status, e.via]), [['codebase-memory-mcp', 'path', 'path'], ['codegraph', 'path', 'path']]);
  assert.ok(run.json.warnings.some((w) => /codegraph 1.6.7: not installed by brief2app \(not installed, and downloads are off .*\); using the pinned copy found on PATH/.test(w)));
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
  // resume keeps the engines installed: only codegraph is needed by a run, so a missing codebase-memory-mcp warns.
  const onlyCg = cli(root, ['resume', runId], envFor(root, enginePath(root, { cg: true })));
  assert.equal(onlyCg.code, 0, onlyCg.stderr);
  assert.deepEqual(onlyCg.json.engineInstall.map((e) => [e.id, e.status]), [['codegraph', 'path']]);
  assert.match(onlyCg.json.warnings.join('\n'), /codebase-memory-mcp 0.13.0 could not be installed .*not needed by resuming run/);
  const noCg = cli(root, ['resume', runId], envFor(root, enginePath(root)));
  assert.equal(noCg.code, 1);
  assert.match(noCg.stderr, new RegExp(`^error: codegraph 1.6.7 is required for resuming run ${runId} \\(engines.impact: auto\\)`, 'm'));
});

test('engines install (neutral runtime): fresh install from integrity-checked pins into <B2A_DATA_DIR>/engines/<id>/<version>, then a no-op; pin change pruned; mismatch refused; the plugin copy runs, not PATH', (t) => {
  const root = tmpProject(t);
  const data = path.join(root, 'neutral-data');
  const bin = enginePath(root, { cg: true, npm: true, cgName: 'path-codegraph' });
  const env = envFor(root, bin, { B2A_RUNTIME: 'neutral', B2A_PROJECT_DIR: root, B2A_DATA_DIR: data, ...localPins(root) });
  const b2a = (...a) => cli(root, a, env);
  const check = b2a('engines', 'install', '--check');
  assert.equal(check.code, 1);
  assert.deepEqual([check.json.ok, check.json.dataDir, check.json.engines.map((e) => [e.id, e.installed, e.wanted]), check.json.next], [false, path.join(data, 'engines'), [['codebase-memory-mcp', false, true], ['codegraph', false, true]], 'brief2app engines install']);
  // An old pin of codegraph is pruned once the new one is installed.
  write(path.join(data, 'engines', 'codegraph', '1.6.6', MARKER), JSON.stringify({ id: 'codegraph', version: '1.6.6', bin: 'x' }));
  const first = b2a('engines', 'install');
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(first.json.engines.map((e) => [e.id, e.status, e.pruned ?? []]), [['codebase-memory-mcp', 'installed', []], ['codegraph', 'installed', ['1.6.6']]]);
  for (const [id, v] of [['codebase-memory-mcp', '0.13.0'], ['codegraph', '1.6.7']]) assert.ok(fs.existsSync(path.join(data, 'engines', id, v, MARKER)), id);
  assert.deepEqual(fs.readdirSync(path.join(data, 'engines', 'codegraph')), ['1.6.7']);
  const npm = spawns(root).filter((s) => s.bin === 'npm');
  assert.deepEqual([npm.length, npm[0].a.slice(0, 2), npm[0].ignoreScripts], [1, ['ci', '--ignore-scripts'], 'true']);
  // The installer's version check ran the plugin copy (the bundle launcher) with telemetry off.
  const cgSpawns = spawns(root).filter((s) => s.bin === 'codegraph');
  assert.ok(cgSpawns.length && cgSpawns.every((s) => s.telemetry === '0' && s.dnt === '1' && s.noDownload === '1' && s.noUpdate === '1'));
  // Present: a no-op.
  const before = spawns(root).length;
  const again = b2a('engines', 'install');
  assert.deepEqual([again.json.engines.map((e) => e.status), spawns(root).length], [['present', 'present'], before]);
  assert.equal(b2a('engines', 'install', '--check').code, 0);
  // status: ready from the plugin copy; the codegraph on PATH is never run.
  const status = b2a('engines', 'status');
  assert.deepEqual(status.json.engines.map((e) => [e.status, e.installed]), [['ready', path.join(data, 'engines', 'codebase-memory-mcp', '0.13.0')], ['ready', path.join(data, 'engines', 'codegraph', '1.6.7')]]);
  assert.equal(spawns(root).filter((s) => s.bin === 'path-codegraph').length, 0);
  // An archive that does not match its pinned sha256 is refused: nothing installed, the error names engine, step and fix.
  fs.rmSync(path.join(data, 'engines', 'codebase-memory-mcp'), { recursive: true });
  const bad = cli(root, ['engines', 'install', '--engine', 'codebase-memory-mcp'], { ...env, ...localPins(root, { badSha: true }) });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /codebase-memory-mcp 0.13.0 is required for engines install \(engines.systemMap: codebase-memory-mcp\) but could not be installed: integrity mismatch: cbm.tar.gz has sha256 [a-f0-9]{64}, pinned 0{64}; refused, nothing installed\. Fix:/);
  assert.deepEqual(fs.readdirSync(path.join(data, 'engines', 'codebase-memory-mcp')), []);
  // npm's own integrity refusal, and --engine names only known engines.
  fs.rmSync(path.join(data, 'engines', 'codegraph'), { recursive: true });
  // (no codegraph on PATH here: a pinned PATH copy would be the fallback)
  const npmBad = cli(root, ['engines', 'install', '--engine', 'codegraph'], { ...env, PATH: enginePath(root, { npm: true }), FAKE_NPM_FAIL: 'EINTEGRITY' });
  assert.match(npmBad.stderr, /codegraph 1.6.7 is required for engines install .*integrity mismatch: npm ci refused a package that does not match the lockfile/);
  assert.match(b2a('engines', 'install', '--engine', 'serena').stderr, /usage: --engine must be one of codebase-memory-mcp, codegraph/);
  // --engine installs that engine even when the org config turns it off.
  write(path.join(root, '.brief2app', 'org-config.yaml'), 'schemaVersion: 1\nengines: { systemMap: off, impact: off }\n');
  assert.deepEqual(b2a('engines', 'install').json.engines.map((e) => e.status), ['off', 'off']);
  assert.equal(b2a('engines', 'install', '--check').json.ok, true, 'nothing is wanted when both are off');
  assert.deepEqual(b2a('engines', 'install', '--engine', 'codegraph').json.engines.map((e) => [e.id, e.status]), [['codegraph', 'installed']]);
});

test('engines outdated: newer upstream releases from gh and npm, read-only; unknown when offline', (t) => {
  const root = tmpProject(t);
  const bin = enginePath(root, { npm: true, gh: true });
  const r = cli(root, ['engines', 'outdated'], envFor(root, bin, { FAKE_GH_LATEST: 'v0.14.0', FAKE_NPM_LATEST: '1.6.7' }));
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([r.json.engines.map((e) => [e.id, e.latest, e.status]), r.json.outdated], [[['codebase-memory-mcp', '0.14.0', 'outdated'], ['codegraph', '1.6.7', 'current']], ['codebase-memory-mcp']]);
  assert.match(r.json.note, /pin bump in a plugin release/);
  const off = cli(root, ['engines', 'outdated'], envFor(root, bin));
  assert.equal(off.code, 0);
  assert.deepEqual(off.json.engines.map((e) => e.status), ['unknown', 'unknown']);
  assert.ok(spawns(root).filter((s) => s.bin === 'gh').every((s) => s.a[0] === 'api'));
});

test('required engines: onboarding and impact analyze stop with a clear error when an engine cannot be installed or run; off runs without; the plugin copy is installed on onboard init', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  const cfg = (extra = '') => write(path.join(root, '.brief2app', 'org-config.yaml'), `schemaVersion: 1\n${extra}projects:\n  shop:\n    repos: [api, client, web]\n    approvers: [${JSON.stringify(identityIn(root))}]\n`);
  cfg();
  const offline = envFor(root, enginePath(root));
  // Offline, nothing installed, nothing on PATH: onboard init stops before any state is written.
  const init = cli(root, ['onboard', 'init', '--project', 'shop'], offline);
  assert.equal(init.code, 1);
  assert.match(init.stderr, /^error: codebase-memory-mcp 0.13.0 is required for onboarding shop \(onboard init\) \(engines.systemMap: auto\) but could not be installed: not installed, and downloads are off \(B2A_ENGINES_OFFLINE=1\)\. Fix: .*; or set engines.systemMap: off in the org config to run without it\.$/m);
  assert.match(init.stderr, /^codegraph 1.6.7 is required for onboarding shop/m);
  assert.ok(!fs.existsSync(path.join(root, '.brief2app', 'onboarding', 'shop')));
  // Online (local pins): onboard init installs both into the plugin data dir; system-index runs the plugin copies.
  const env = envFor(root, enginePath(root, { npm: true, cg: true, cgName: 'path-codegraph' }), localPins(root));
  const b2a = (...a) => cli(root, a, env);
  const ok = b2a('onboard', 'init', '--project', 'shop');
  assert.equal(ok.code, 0, ok.stderr);
  assert.deepEqual(ok.json.engineInstall.map((e) => [e.id, e.status]), [['codebase-memory-mcp', 'installed'], ['codegraph', 'installed']]);
  assert.equal(b2a('onboard', 'snapshot', 'shop').code, 0);
  assert.equal(b2a('onboard', 'facts', 'shop').code, 0);
  const idx = b2a('onboard', 'system-index', 'shop');
  assert.equal(idx.code, 0, idx.stderr);
  assert.deepEqual(idx.json.engines.map((e) => [e.id, e.status]), [['codebase-memory-mcp', 'ran'], ['codegraph', 'ran']]);
  assert.equal(spawns(root).filter((s) => s.bin === 'path-codegraph').length, 0, 'the PATH copy is never used while the plugin copy exists');
  assert.ok(spawns(root).filter((s) => s.bin === 'codegraph').every((s) => s.telemetry === '0' && s.dnt === '1'));
  // The engine cannot run (its index fails): the step stops, the system map is not rewritten, the report is kept.
  const P = path.join(root, '.brief2app', 'projects', 'shop');
  const mapBefore = fs.readFileSync(path.join(P, 'system-map.json'), 'utf8');
  fs.rmSync(path.join(root, '.brief2app', 'onboarding', 'shop', 'engine-report.json'));
  const broken = cli(root, ['onboard', 'system-index', 'shop'], { ...env, FAKE_CBM_FAIL: '1' });
  assert.equal(broken.code, 1);
  assert.match(broken.stderr, /^error: codebase-memory-mcp 0.13.0 failed at systemMap of onboard system-index shop \(step system-map\): index failed: api: index broke; .*Fix: run "brief2app engines install --engine codebase-memory-mcp" and retry .*or set engines.systemMap: off in the org config to run without it\.$/m);
  assert.equal(fs.readFileSync(path.join(P, 'system-map.json'), 'utf8'), mapBefore);
  assert.equal(json(path.join(root, '.brief2app', 'onboarding', 'shop', 'engine-report.json')).engines.find((e) => e.id === 'codebase-memory-mcp').status, 'failed');
  // engines.systemMap: off: the same step runs without that engine.
  cfg('engines: { systemMap: off }\n');
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--recheck').code, 0);
  const off = cli(root, ['onboard', 'system-index', 'shop'], { ...env, FAKE_CBM_FAIL: '1' });
  assert.equal(off.code, 0, off.stderr);
  assert.deepEqual(off.json.engines.map((e) => e.id), ['codegraph']);

  // impact analyze: offline with nothing installed (a fresh data dir) stops before the analysis, naming codegraph.
  const fresh = { B2A_DATA_DIR: path.join(root, '.fresh-data') };
  const manifestDir = path.join(root, 'standalone');
  put(path.join(manifestDir, 'project-profile.json'), { project: 'solo', repos: [{ name: 'api', path: 'api' }] });
  const api = path.join(root, 'api');
  git(api, 'checkout', '-q', '-b', 'feature');
  commit(api, { 'src/orders/service.ts': 'export function total(a: number) { return a * 3; }\n' });
  git(api, 'checkout', '-q', 'main');
  const out = path.join(root, 'trial', 'impact.json');
  const none = cli(root, ['impact', 'analyze', '--profile-dir', manifestDir, '--base', 'main', '--head', 'feature', '--out', out], { ...offline, ...fresh });
  assert.equal(none.code, 1);
  assert.match(none.stderr, /^error: codegraph 1.6.7 is required for impact analyze \(engines.impact: auto\) but could not be installed/m);
  // A pinned PATH copy (offline fallback) whose index fails: the step stops, no impact report, the engine report is kept.
  const pathOnly = envFor(root, enginePath(root, { cg: true }), { FAKE_CG_FAIL: '1', ...fresh });
  const failed = cli(root, ['impact', 'analyze', '--profile-dir', manifestDir, '--base', 'main', '--head', 'feature', '--out', out], pathOnly);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /^error: codegraph 1.6.7 failed at impact of impact analyze: index failed: api: codegraph init: init broke/m);
  assert.ok(!fs.existsSync(out));
  assert.equal(json(path.join(root, 'trial', 'engine-report.json')).engines[0].status, 'failed');
  // Without a diff the engine is not needed: no install, no stop.
  const seedFile = put(path.join(root, 'seed.json'), { version: 1, request: 'orders', touched: [{ unit: 'api:src/orders/service.ts', why: 'totals' }] });
  const seedRun = cli(root, ['impact', 'analyze', '--profile-dir', manifestDir, '--seed', seedFile], { ...offline, ...fresh });
  assert.equal(seedRun.code, 0, seedRun.stderr);
  assert.deepEqual(seedRun.json.analysis.engines, []);
});
