// Optional code-graph engines (ADR-029): config resolution, version pins, spawn env, the merge and conflict rules,
// the engine report (counts, examples, timings, cost join). No real engine and no network: the engine CLIs are
// injected runners answering with the synthetic JSON in test/fixtures/engines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { tmpProject, FIX } from './helpers.mjs';
import { git, commit } from './onboard-helpers.mjs';
import { scriptWorkspace, SPEC } from './script-fixtures.mjs';
import { repoFacts } from '../lib/core/project/repo-facts.mjs';
import { buildSystemIndex } from '../lib/core/project/system-index.mjs';
import { analyzeImpact } from '../lib/core/impact/impact-analyze.mjs';
import { validate } from '../lib/util/validate.mjs';
import * as engines from '../lib/infra/engines/index.mjs';
import * as cbm from '../lib/infra/engines/codebase-memory.mjs';
import * as cg from '../lib/infra/engines/codegraph.mjs';
import { PINNED, ENGINE_ENV, engineEnv, versionIn } from '../lib/infra/tools.mjs';

const fixture = (name) => JSON.parse(fs.readFileSync(path.join(FIX, 'engines', name), 'utf8'));
const ok = (stdout) => ({ code: 0, stdout, stderr: '', error: null });
const found = (name) => () => ({ cmd: `/fake/bin/${name}`, args: [], via: 'path' });
const missing = (name) => () => ({ unavailable: `${name}: not in node_modules/.bin, not on PATH` });

/** Factories whose binaries resolve as given (found or missing); the runner is the plan's. */
const factories = ({ cbmTool = missing('codebase-memory-mcp'), cgTool = missing('codegraph') } = {}) => ({
  [cbm.ID]: (o) => cbm.create({ ...o, resolve: cbmTool }),
  [cg.ID]: (o) => cg.create({ ...o, resolve: cgTool }),
});

/** A clock that advances 100 ms per reading: every timed engine call takes exactly 100 ms. */
const stepClock = () => { let t = 0; return () => (t += 100); };

/** One runner for both fake engines, dispatching on the binary name; records every spawn. */
function engineRunner({ cbmFix = {}, cbmVersion = PINNED[cbm.ID], cgVersion = PINNED[cg.ID], cgImpact = {}, cgFlows = null, failIndex = null, failCross = false, failInit = false } = {}) {
  const calls = [];
  const run = (cmd, args, opts = {}) => {
    const name = path.basename(cmd);
    const payload = args.includes('--args-file') ? JSON.parse(fs.readFileSync(args[args.indexOf('--args-file') + 1], 'utf8')) : null;
    calls.push({ name, args, opts, payload });
    if (name === cbm.ID) {
      if (args[0] === '--version') return ok(`codebase-memory-mcp v${cbmVersion}\n`);
      const tool = args[2];
      if (tool === 'index_repository' && payload.mode === 'cross-repo-intelligence') return failCross ? { code: 1, stdout: '', stderr: 'cross-repo pass broke' } : ok('{"cross_repo":{"status":"ran"}}');
      if (tool === 'index_repository') {
        if (failIndex && payload.name.endsWith(`-${failIndex}`)) return { code: 2, stdout: '', stderr: 'index broke\n' };
        fs.mkdirSync(opts.env.CBM_CACHE_DIR, { recursive: true });
        fs.writeFileSync(path.join(opts.env.CBM_CACHE_DIR, `${payload.name}.db`), 'x'.repeat(100));
        return ok(JSON.stringify({ project: payload.name, nodes: 10 }));
      }
      if (tool === 'query_graph') return ok(JSON.stringify(cbmFix[payload.project]?.[payload.query.includes('CROSS_HTTP_CALLS') ? 'crossLinks' : 'routes'] ?? { rows: [] }));
      return { code: 1, stdout: '', stderr: 'unknown tool' };
    }
    if (name === cg.ID) {
      const [sub] = args;
      if (sub === 'version') return ok(`${cgVersion}\n`);
      if (sub === 'init') {
        if (failInit) return { code: 1, stdout: '', stderr: 'init broke' };
        fs.mkdirSync(path.join(args[1], '.codegraph'), { recursive: true });
        fs.writeFileSync(path.join(args[1], '.codegraph', 'codegraph.db'), 'y'.repeat(50));
        return ok('Indexed 12 files');
      }
      if (sub === 'affected') return cgImpact.affected ? ok(JSON.stringify(cgImpact.affected)) : { code: 1, stdout: '', stderr: 'affected broke' };
      if (sub === 'impact') return cgImpact.impact?.[args[1]] ? ok(JSON.stringify(cgImpact.impact[args[1]])) : ok(`Symbol "${args[1]}" not found`);
      if (sub === 'query') return cgFlows ? ok(JSON.stringify(cgFlows.query)) : { code: 1, stdout: '', stderr: 'no index' };
      if (sub === 'callees') return ok(JSON.stringify(cgFlows.callees[args[1]] ?? { callees: [] }));
      if (sub === 'callers') return ok(JSON.stringify(cgFlows.callers[args[1]] ?? { callers: [] }));
    }
    return { code: 1, stdout: '', stderr: 'no answer' }; // nx, ast-grep, sg, jest: not installed here
  };
  return { run, calls };
}

const shopRepos = (root) => ['api', 'client', 'web'].map((name) => ({ name, dir: path.join(root, name), facts: repoFacts(path.join(root, name)) }));
const NOW = new Date('2026-12-28T00:00:00Z');

test('tools: pinned engine versions, a fixed engine env no caller can override, version parsing', () => {
  assert.deepEqual(PINNED, { 'codebase-memory-mcp': '0.13.0', codegraph: '1.6.7' });
  assert.equal(ENGINE_ENV.codegraph.CODEGRAPH_TELEMETRY, '0');
  assert.deepEqual(engineEnv('codegraph', { CODEGRAPH_TELEMETRY: '1', CODEGRAPH_NO_DOWNLOAD: '0', X: 'y' }), { X: 'y', CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', CODEGRAPH_NO_DOWNLOAD: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_WATCH: '1', CODEGRAPH_NO_PROMPT_HOOK: '1' });
  assert.deepEqual(engineEnv('other', { A: '1' }), { A: '1' });
  assert.deepEqual([versionIn('v0.13.0\n'), versionIn('codegraph 1.6.7-rc.1'), versionIn('nothing'), versionIn(null)], ['0.13.0', '1.6.7-rc.1', null, null]);
});

test('config: auto, off and a named engine; missing, unreadable and mismatched versions never fail the run', (t) => {
  const dir = tmpProject(t);
  const plan = (config, f, run = engineRunner().run) => engines.planEngines({ config, dataDir: dir, run, factories: f });
  assert.equal(engines.settingOf(null, 'impact'), 'auto');
  assert.equal(engines.settingOf({ engines: { impact: '' } }, 'impact'), 'auto');
  assert.equal(engines.engineDataDir(dir), path.join(dir, 'engines'));
  assert.match(engines.engineDataDir(undefined), /\.brief2app[\\/]engines$/);
  // auto, not installed: skipped with a reason. Named, not installed: unavailable.
  assert.deepEqual(engines.resolveEngine(plan(null, factories()), 'impact').entry, { id: 'codegraph', version: '1.6.7', status: 'skipped', reason: 'not installed (codegraph: not in node_modules/.bin, not on PATH)' });
  assert.equal(engines.resolveEngine(plan({ engines: { impact: 'codegraph' } }, factories()), 'impact').entry.status, 'unavailable');
  assert.match(engines.resolveEngine(plan({ engines: { systemMap: 'codegraph' } }, factories()), 'systemMap').entry.reason, /not an engine for this call site/);
  // off: no spawn at all, even when installed.
  const r = engineRunner();
  const off = engines.resolveEngine(plan({ engines: { impact: 'off' } }, factories({ cgTool: found('codegraph') }), r.run), 'impact');
  assert.deepEqual([off.engine, off.entry.status, off.entry.reason, r.calls.length], [null, 'off', 'engines.impact is off in the org config', 0]);
  // A different version: unavailable, version mismatch, with the version found.
  const wrong = engines.resolveEngine(plan(null, factories({ cgTool: found('codegraph') }), engineRunner({ cgVersion: '1.5.0' }).run), 'impact');
  assert.deepEqual(wrong.entry, { id: 'codegraph', version: '1.6.7', status: 'unavailable', reason: 'version mismatch: found 1.5.0, pinned 1.6.7', found: '1.5.0' });
  const wrongCbm = engines.resolveEngine(plan(null, factories({ cbmTool: found(cbm.ID) }), engineRunner({ cbmVersion: '0.12.1' }).run), 'systemMap');
  assert.equal(wrongCbm.entry.reason, 'version mismatch: found 0.12.1, pinned 0.13.0');
  const broken = engines.resolveEngine(plan(null, factories({ cgTool: found('codegraph') }), () => ({ code: 127, stdout: '', stderr: 'exec failed' })), 'impact');
  assert.deepEqual([broken.entry.status, broken.entry.reason], ['unavailable', 'version check failed: exec failed']);
  const brokenCbm = engines.resolveEngine(plan(null, factories({ cbmTool: found(cbm.ID) }), () => ({ code: 0, stdout: 'no version' })), 'systemMap');
  assert.match(brokenCbm.entry.reason, /^version check failed/);
  const ready = engines.resolveEngine(plan(null, factories({ cgTool: found('codegraph') })), 'impact');
  assert.deepEqual([!!ready.engine, ready.entry.status], [true, 'ran']);
  assert.deepEqual(engines.listedEngines([ready.entry, { id: 'codebase-memory-mcp', version: '0.13.0', status: 'skipped', reason: 'x' }, { ...ready.entry }]), [{ id: 'codegraph', version: '1.6.7', status: 'ran' }]);
});

test('no engine installed: the system index and the impact report are the scripts\' alone, plus engines: []; the report lists both engines as skipped', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  const repos = shopRepos(root);
  const { run } = engineRunner();
  const existing = { repos: [], flows: [{ id: 'FLOW-001', name: 'Checkout', paths: ['web:src/checkout/**'] }] };
  const before = buildSystemIndex({ project: 'shop', repos, existing, run, now: NOW });
  const plan = engines.planEngines({ dataDir: path.join(root, '.data'), run, factories: factories() });
  const after = buildSystemIndex({ project: 'shop', repos, existing, run, engines: plan, now: NOW });
  assert.deepEqual(after, before);
  assert.deepEqual(after.index.engines, []);
  for (const k of ['crossRepoEdges', 'engineConflicts', 'uiFlows']) assert.equal(k in after.index, false);
  assert.ok(after.systemMap.calls.every((c) => !('source' in c)));
  assert.deepEqual(validate('system-index.schema.json', after.index).errors, []);
  const report = engines.mergeReport(null, { scope: { kind: 'onboarding', id: 'shop' }, updates: plan.updates, now: NOW });
  assert.deepEqual(validate('engine-report.schema.json', report).errors, []);
  assert.deepEqual(report.engines.map((e) => [e.id, e.status, Object.keys(e.callSites)]), [['codebase-memory-mcp', 'skipped', ['systemMap']], ['codegraph', 'skipped', ['flows']]]);
  assert.match(report.engines[0].reason, /^not installed/);
  assert.equal(report.engines[1].callSites.flows.cost, null);
  assert.ok(!fs.existsSync(path.join(root, '.data')), 'nothing indexed, nothing written');

  // The impact report: identical, plus analysis.engines: [] (from a diff and from a seed).
  git(path.join(root, 'api'), 'checkout', '-q', '-b', 'feature');
  commit(path.join(root, 'api'), { 'src/orders/service.ts': 'export function total(a: number) { return a * 2; }\n' });
  git(path.join(root, 'api'), 'checkout', '-q', 'main');
  const impactRepos = repos.map(({ name, dir }) => ({ name, dir }));
  const plain = analyzeImpact({ repos: impactRepos, base: 'main', head: 'feature', run, now: NOW });
  const iplan = engines.planEngines({ dataDir: path.join(root, '.data'), run, factories: factories() });
  const withPlan = analyzeImpact({ repos: impactRepos, base: 'main', head: 'feature', run, engines: iplan, now: NOW });
  assert.deepEqual(withPlan, plain);
  assert.deepEqual(plain.analysis.engines, []);
  assert.deepEqual(iplan.updates.map((u) => [u.entry.id, u.callSite, u.section.status, u.section.base, u.section.head]), [['codegraph', 'impact', 'skipped', 'main', 'feature']]);
  const seeded = engines.planEngines({ config: { engines: { impact: 'off' } }, dataDir: path.join(root, '.data'), run, factories: factories() });
  analyzeImpact({ repos: impactRepos, seed: { version: 1, touched: [{ unit: 'web:src/home.tsx', why: 'x' }] }, engines: seeded });
  assert.deepEqual(seeded.updates.map((u) => [u.section.status, u.section.reason]), [['off', 'engines.impact is off in the org config']]);
  const noDiff = engines.planEngines({ dataDir: path.join(root, '.data'), run, factories: factories() });
  analyzeImpact({ repos: impactRepos, seed: { version: 1, touched: [{ unit: 'web:src/home.tsx', why: 'x' }] }, engines: noDiff });
  assert.deepEqual(noDiff.updates.map((u) => [u.section.status, u.section.reason]), [['skipped', 'no diff: the engine runs only with --base and --head']]);
});

test('system map with a fake codebase-memory-mcp: one combined index, links and routes tagged, the script wins, report counts 2/3/1 with examples, timings and cost', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  const repos = shopRepos(root);
  const data = path.join(root, '.data');
  const { run, calls } = engineRunner({ cbmFix: fixture('cbm-system-map.json') });
  const plan = engines.planEngines({ dataDir: data, run, factories: factories({ cbmTool: found(cbm.ID) }), clock: stepClock() });
  const { index, systemMap } = buildSystemIndex({ project: 'shop', repos, existing: { repos: [], flows: [] }, run, engines: plan, now: NOW });
  assert.deepEqual(validate('system-index.schema.json', index).errors, []);
  assert.deepEqual(validate('system-map.schema.json', systemMap).errors, []);

  // One combined index: every repo indexed once, then the cross-repo pass from each repo to all the others.
  const cbmCalls = calls.filter((c) => c.name === cbm.ID && c.payload);
  const indexCalls = cbmCalls.filter((c) => c.args[2] === 'index_repository');
  assert.deepEqual(indexCalls.filter((c) => !c.payload.mode).map((c) => c.payload.name), ['b2a-shop-api', 'b2a-shop-client', 'b2a-shop-web']);
  assert.deepEqual(indexCalls.filter((c) => c.payload.mode).map((c) => [c.payload.name, c.payload.target_projects]), [
    ['b2a-shop-api', ['b2a-shop-client', 'b2a-shop-web']], ['b2a-shop-client', ['b2a-shop-api', 'b2a-shop-web']], ['b2a-shop-web', ['b2a-shop-api', 'b2a-shop-client']]]);
  assert.ok(indexCalls.every((c) => c.payload.repo_path.startsWith(root) && c.opts.env.CBM_CACHE_DIR === path.join(data, 'engines', cbm.ID, 'index')));
  assert.ok(cbmCalls.every((c) => c.args[0] === 'cli' && c.args[1] === '--quiet'));
  assert.equal(index.crossRepoEdges, 'ran');
  assert.deepEqual(index.engines, [{ id: 'codebase-memory-mcp', version: '0.13.0', status: 'ran' }]);

  // Calls: both script calls confirmed (tagged both with the engine); the contradicting link is a conflict.
  assert.deepEqual(systemMap.calls.map((c) => [c.from, c.to, c.source, c.engine]), [['client', 'api', 'both', 'codebase-memory-mcp@0.13.0'], ['web', 'api', 'both', 'codebase-memory-mcp@0.13.0']]);
  assert.deepEqual(index.engineConflicts, [{ kind: 'link', from: 'web', method: 'GET', path: '/orders/{id}', file: 'src/checkout/proxy.ts', line: 7, script: 'api', engine: 'client', kept: 'script', reason: 'the OpenAPI spec of api owns GET /orders/{id}', by: 'codebase-memory-mcp@0.13.0' }]);
  // Routes: the engine's route-to-handler edges are added (the script had none without ast-grep); spec routes skipped.
  assert.deepEqual(systemMap.routes, [
    { repo: 'api', method: 'GET', path: '/orders/:id', file: 'src/app.ts', line: 10, handler: 'getOrder', source: 'engine', engine: 'codebase-memory-mcp@0.13.0' },
    { repo: 'api', method: 'GET', path: '/health', file: 'src/health.ts', line: 1, handler: 'health', source: 'engine', engine: 'codebase-memory-mcp@0.13.0' },
  ]);
  for (const item of [...systemMap.calls, ...systemMap.routes]) assert.deepEqual(validate('engine-result.schema.json', item).errors, [], JSON.stringify(item));
  assert.deepEqual(index.scriptOwned.routes, systemMap.routes);

  // The report: exactly 2 added, 3 confirmed, 1 contradicted, with examples and timings.
  const report = engines.mergeReport(null, { scope: { kind: 'onboarding', id: 'shop' }, updates: plan.updates, now: NOW });
  const sm = report.engines.find((e) => e.id === cbm.ID).callSites.systemMap;
  assert.deepEqual([sm.status, sm.added.count, sm.confirmed.count, sm.contradicted.count, sm.scriptOnly], ['ran', 2, 3, 1, 0]);
  assert.deepEqual(sm.added.examples, [{ kind: 'route', repo: 'api', path: 'src/app.ts', line: 10, target: 'GET /orders/:id' }, { kind: 'route', repo: 'api', path: 'src/health.ts', line: 1, target: 'GET /health' }]);
  assert.deepEqual(sm.confirmed.examples.map((e) => [e.repo, e.path, e.target]), [['client', 'src/generated/api.ts', 'api POST /orders'], ['web', 'src/checkout/summary.tsx', 'api GET /orders/{id}'], ['web', 'src/home.tsx', 'api GET /health']]);
  assert.deepEqual(sm.contradicted.examples, [{ kind: 'link', repo: 'web', path: 'src/checkout/proxy.ts', line: 7, target: 'client GET /orders/{id}' }]);
  assert.deepEqual(sm.time, { indexMs: 100, queryMs: 100, indexBytes: 300 });
  assert.deepEqual([sm.crossRepoEdges, sm.repos], ['ran', ['api', 'client', 'web']]);
  // Cost from a fixture ledger: the system-mapper's cost times the engine-only share (2 / 5).
  engines.joinCost(report, fixture('ledger.json'));
  assert.deepEqual(sm.cost, { method: 'reading role ledger cost x share of engine-only items in the merged output', share: 0.4, tokens: 4000, usd: 0.8, entries: 1, byTask: [{ role: 'system-mapper', taskId: 'system-map', tokens: 4000, usd: 0.8 }] });
  assert.equal('costReason' in sm, false);
  assert.deepEqual(validate('engine-report.schema.json', report).errors, []);
  // No matching ledger entries, or no ledger: null with a reason.
  engines.joinCost(report, fixture('ledger.json').filter((e) => e.role === 'developer'));
  assert.deepEqual([sm.cost, sm.costReason], [null, 'no ledger entries of system-mapper (the agent that reads the merged output) yet']);
  engines.joinCost(report, null);
  assert.match(sm.costReason, /no cost ledger/);
  assert.match(report.engines.find((e) => e.id === cg.ID).callSites.flows.costReason, /engine skipped/);
  assert.deepEqual(validate('engine-report.schema.json', report).errors, []);
});

test('codebase-memory-mcp: a combined index that cannot be built drops cross-repo links (crossRepoEdges: unavailable); a failed index is recorded', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  const repos = shopRepos(root);
  const fix = fixture('cbm-system-map.json');
  const one = engineRunner({ cbmFix: fix, failIndex: 'client' });
  const plan = engines.planEngines({ dataDir: path.join(root, '.data'), run: one.run, factories: factories({ cbmTool: found(cbm.ID) }) });
  const { index, systemMap } = buildSystemIndex({ project: 'shop', repos, run: one.run, engines: plan, now: NOW });
  assert.equal(index.crossRepoEdges, 'unavailable');
  assert.ok(!one.calls.some((c) => c.payload?.mode), 'no cross-repo pass over an incomplete index');
  assert.deepEqual(systemMap.calls.map((c) => c.source), ['script', 'script']);
  assert.equal(systemMap.routes.length, 2);
  const sm = plan.updates.find((u) => u.callSite === 'systemMap');
  assert.match(sm.section.crossRepoReason, /combined index incomplete \(client not indexed\): cross-repo links dropped/);
  assert.match(sm.entry.reason, /not indexed: client: index broke/);
  const cross = engineRunner({ cbmFix: fix, failCross: true });
  const p2 = engines.planEngines({ dataDir: path.join(root, '.data2'), run: cross.run, factories: factories({ cbmTool: found(cbm.ID) }) });
  const r2 = buildSystemIndex({ project: 'shop', repos, run: cross.run, engines: p2, now: NOW });
  assert.equal(r2.index.crossRepoEdges, 'unavailable');
  assert.match(p2.updates[0].section.crossRepoReason, /cross-repo pass failed for api: cross-repo pass broke/);
  // Every repo fails: the engine failed, the script output stays.
  const all = engineRunner({ cbmFix: fix, failIndex: 'api' });
  const run3 = (cmd, args, opts) => (args[2] === 'index_repository' ? { code: 1, stdout: '', stderr: 'disk full' } : all.run(cmd, args, opts));
  const p3 = engines.planEngines({ dataDir: path.join(root, '.data3'), run: run3, factories: factories({ cbmTool: found(cbm.ID) }) });
  const r3 = buildSystemIndex({ project: 'shop', repos, run: run3, engines: p3, now: NOW });
  assert.deepEqual(r3.index.engines, [{ id: 'codebase-memory-mcp', version: '0.13.0', status: 'failed', reason: 'index failed: api: disk full; client: disk full; web: disk full' }]);
  assert.ok(r3.systemMap.calls.every((c) => !('source' in c)));
  assert.deepEqual(validate('system-index.schema.json', r3.index).errors, []);
  // One repo: no cross-repo pass.
  const solo = cbm.create({ run: engineRunner({ cbmFix: fix }).run, dataDir: path.join(root, '.data4'), resolve: found(cbm.ID) });
  assert.equal(solo.available({}).ok, true);
  assert.deepEqual(solo.index({ repos: [repos[0]], project: 'shop' }).crossRepoReason, 'one repo: no cross-repo edges');
});

test('codebase-memory-mcp helpers: query rows from any envelope, routes from fields or names', () => {
  assert.deepEqual(cbm.rowsOf({ columns: ['a', 'b'], rows: [[1, 2]] }), [{ a: 1, b: 2 }]);
  assert.deepEqual(cbm.rowsOf([{ a: 1 }, null, [1]]), [{ a: 1 }]);
  assert.deepEqual(cbm.rowsOf({ content: [{ type: 'text', text: '{"rows":[{"a":3}]}' }] }), [{ a: 3 }]);
  assert.deepEqual(cbm.rowsOf({ content: [{ type: 'text', text: 'oops' }] }), []);
  assert.deepEqual(cbm.rowsOf({ structuredContent: { results: [{ a: 4 }] } }), [{ a: 4 }]);
  assert.deepEqual(cbm.rowsOf({ data: 'x' }), []);
  assert.deepEqual(cbm.rowsOf(null), []);
  assert.deepEqual(cbm.routeOf({ route: 'post /orders' }), { method: 'POST', path: '/orders' });
  assert.deepEqual(cbm.routeOf({ name: 'x', method: 'get', url_path: '/a' }), { method: 'GET', path: '/a' });
  assert.equal(cbm.routeOf({ route: '/only-path' }), null);
});

test('merge rules: an engine link to a repo the script does not call is added with the contract; a route in another file is a conflict', () => {
  const tag = 'codebase-memory-mcp@0.13.0';
  const specs = [{ repo: 'api', operations: [{ operationId: 'getOrder', method: 'get', path: '/orders/{id}' }] }];
  const m = engines.mergeSystemMap({
    calls: [{ from: 'web', to: 'api', via: 'http' }, { from: 'api', to: 'db', via: 'database' }],
    routes: [{ repo: 'api', method: 'GET', path: '/orders/:id', file: 'src/a.ts' }, { repo: 'api', method: 'POST', path: '/orders', file: 'src/b.ts' }],
    specs, contracts: [{ id: 'CON-api', owner: 'api' }], tag,
    items: [
      { kind: 'link', from: 'worker', to: 'api', method: 'GET', path: '/api/v1/orders/:id', file: 'src/job.ts', line: 3 },
      { kind: 'link', from: 'worker', to: 'api', path: '/x', file: 'src/job.ts' },
      { kind: 'link', from: 'web', to: 'mail', method: 'POST', path: '/send', file: 'src/m.ts', line: 1 },
      { kind: 'route', repo: 'api', method: 'get', path: '/v1/orders/{id}', file: 'src/a.ts', handler: 'getOrder' },
      { kind: 'route', repo: 'api', method: 'POST', path: '/orders', file: 'src/other.ts', line: 2 },
      { kind: 'route', repo: 'api', method: 'DELETE', path: '/orders/:id', file: 'src/d.ts' },
      { kind: 'route', repo: 'api', method: 'DELETE', path: '/orders/:id', file: 'src/d.ts' },
    ],
  });
  assert.deepEqual(m.calls.slice(2), [
    { from: 'web', to: 'mail', via: 'http', description: '1 HTTP call site found by codebase-memory-mcp@0.13.0, for example POST /send in src/m.ts:1', source: 'engine', engine: tag },
    { from: 'worker', to: 'api', via: 'http', contract: 'CON-api', description: '2 HTTP call sites found by codebase-memory-mcp@0.13.0, for example GET /api/v1/orders/:id in src/job.ts:3', source: 'engine', engine: tag },
  ]);
  assert.deepEqual(m.calls.slice(0, 2).map((c) => c.source), ['script', 'script']);
  assert.deepEqual(m.routes.map((r) => [r.method, r.path, r.file, r.source, r.handler ?? null]), [['GET', '/orders/:id', 'src/a.ts', 'both', 'getOrder'], ['POST', '/orders', 'src/b.ts', 'script', null], ['DELETE', '/orders/:id', 'src/d.ts', 'engine', null]]);
  assert.deepEqual(m.conflicts.map((c) => [c.kind, c.script, c.engine]), [['route', 'src/b.ts', 'src/other.ts']]);
  assert.deepEqual(m.items.map((i) => i.verdict), ['added', 'added', 'added', 'confirmed', 'contradicted', 'added', 'added']);
  assert.equal(m.scriptOnly, 2); // web->api and POST /orders: found by the script only (known gaps are never contradictions)
  assert.ok(engines.routesMatch('/api/orders/{id}', '/orders/:orderId'));
  assert.ok(!engines.routesMatch('/orders', '/'));
  assert.ok(!engines.routesMatch('/xorders', '/orders'));
  assert.equal(engines.normRoute(''), '/');
});

test('router flows with a fake codegraph: routes, screens, navigation and the script\'s client calls; both when the screen is on a mapped flow', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  const repos = shopRepos(root);
  const data = path.join(root, '.data');
  const { run, calls } = engineRunner({ cgFlows: fixture('codegraph-flows.json') });
  const plan = engines.planEngines({ dataDir: data, run, factories: factories({ cgTool: found('codegraph') }), clock: stepClock() });
  const existing = { repos: [], flows: [{ id: 'FLOW-001', name: 'Checkout', entryPoints: ['web:src/checkout/summary.tsx'], paths: ['web:src/checkout/**'] }, { id: 'FLOW-002', name: 'Account', entryPoints: ['web:src/account.tsx'], paths: [] }] };
  const { index } = buildSystemIndex({ project: 'shop', repos, existing, run, engines: plan, now: NOW });
  assert.deepEqual(validate('system-index.schema.json', index).errors, []);
  assert.deepEqual(index.uiFlows, [
    { repo: 'web', route: '/checkout/:id', file: 'src/routes.tsx', line: 5, screen: { name: 'CheckoutSummary', file: 'src/checkout/summary.tsx', line: 3 },
      navigatedFrom: [{ name: 'goToCheckout', file: 'src/home.tsx', line: 2 }],
      calls: [{ operationId: 'getOrder', method: 'getOrder', file: 'src/checkout/summary.tsx', lines: [4], source: 'script' }],
      source: 'both', engine: 'codegraph@1.6.7', flows: ['FLOW-001'] },
    { repo: 'web', route: '/home', file: 'src/routes.tsx', line: 6, screen: null, navigatedFrom: [], calls: [], source: 'engine', engine: 'codegraph@1.6.7' },
  ]);
  for (const f of index.uiFlows) assert.deepEqual(validate('engine-result.schema.json', f).errors, []);
  assert.deepEqual(index.engines, [{ id: 'codegraph', version: '1.6.7', status: 'ran' }]);
  // Only the UI repo is indexed, outside the repo; telemetry is off on every codegraph spawn.
  const cgCalls = calls.filter((c) => c.name === 'codegraph');
  assert.deepEqual(cgCalls.filter((c) => c.args[0] === 'init').length, 1);
  assert.ok(cgCalls.every((c) => c.opts.env.CODEGRAPH_TELEMETRY === '0' && c.opts.env.DO_NOT_TRACK === '1'), 'telemetry off on every spawn');
  assert.ok(cgCalls.filter((c) => c.args[0] !== 'version').every((c) => c.opts.cwd.startsWith(path.join(data, 'engines', 'codegraph', 'index'))));
  assert.equal(git(path.join(root, 'web'), 'status', '--porcelain'), '');
  const report = engines.mergeReport(null, { scope: { kind: 'onboarding', id: 'shop' }, updates: plan.updates, now: NOW });
  const fl = report.engines.find((e) => e.id === 'codegraph').callSites.flows;
  assert.deepEqual([fl.added.count, fl.confirmed.count, fl.contradicted.count, fl.scriptOnly, fl.time], [1, 1, 0, 1, { indexMs: 100, queryMs: 100, indexBytes: 50 }]);
  assert.deepEqual(fl.confirmed.examples, [{ kind: 'flow', repo: 'web', path: 'src/routes.tsx', line: 5, target: '/checkout/:id -> src/checkout/summary.tsx' }]);
  assert.deepEqual(validate('engine-report.schema.json', report).errors, []);
  // An index that fails: flows failed, nothing added.
  const bad = engineRunner({ failInit: true });
  const p2 = engines.planEngines({ dataDir: path.join(root, '.data2'), run: bad.run, factories: factories({ cgTool: found('codegraph') }) });
  const r2 = buildSystemIndex({ project: 'shop', repos, run: bad.run, engines: p2, now: NOW });
  assert.equal('uiFlows' in r2.index, false);
  assert.deepEqual(r2.index.engines.map((e) => [e.id, e.status]), [['codegraph', 'failed']]);
  assert.match(r2.index.engines[0].reason, /index failed: web: codegraph init: init broke/);
  // No route query answer: no flows, the engine still ran.
  const quiet = engineRunner();
  const p3 = engines.planEngines({ dataDir: path.join(root, '.data3'), run: quiet.run, factories: factories({ cgTool: found('codegraph') }) });
  assert.equal('uiFlows' in buildSystemIndex({ project: 'shop', repos, run: quiet.run, engines: p3, now: NOW }).index, false);
});

/** The api repo on a feature branch: total() changes in src/orders/service.ts, x in other.ts. */
function featureBranch(root) {
  const api = path.join(root, 'api');
  git(api, 'checkout', '-q', '-b', 'feature');
  commit(api, { 'src/orders/service.ts': 'export function total(a: number) { return a * 2; }\n', 'src/orders/other.ts': 'export const x = 2;\n', 'README.md': 'x\n', 'openapi/openapi.yaml': SPEC.replace('version: "1.0"', 'version: "1.1"') });
  git(api, 'checkout', '-q', 'main');
  return api;
}

const IMPACT_MAP = {
  version: 1, project: 'shop', repos: [], calls: [], contracts: [], dataStores: [], queues: [],
  dependencyIndex: [{ unit: 'api:src/orders/**', kind: 'code', dependents: ['api:src/payments/charge.ts'] }], flows: [],
};

test('impact with a fake codegraph: dependents and tests tagged by source, jest wins over the engine, report with base and head, repo left clean', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  const api = featureBranch(root);
  const data = path.join(root, '.data');
  const repos = ['api', 'client', 'web'].map((name) => ({ name, dir: path.join(root, name) }));
  const { run, calls } = engineRunner({ cgImpact: fixture('codegraph-impact.json') });
  const plan = engines.planEngines({ dataDir: data, run, factories: factories({ cgTool: found('codegraph') }), clock: stepClock() });
  const report = analyzeImpact({ repos, base: 'main', head: 'feature', systemMap: IMPACT_MAP, run, engines: plan, now: NOW });
  assert.deepEqual(validate('impact-report.schema.json', report).errors, []);
  assert.deepEqual(report.analysis.engines, [{ id: 'codegraph', version: '1.6.7', status: 'ran' }]);
  const dep = (u) => report.dependents.find((d) => d.unit === u);
  assert.deepEqual(dep('api:src/payments/charge.ts'), { unit: 'api:src/payments/charge.ts', of: 'api:src/orders/other.ts', via: 'code', level: 'direct', risk: 'medium', source: 'both', engine: 'codegraph@1.6.7', tests: [] });
  assert.deepEqual(dep('api:src/checkout.ts#checkout'), { unit: 'api:src/checkout.ts#checkout', of: 'api:src/orders/service.ts', via: 'code', level: 'indirect', risk: 'low', tests: [], source: 'engine', engine: 'codegraph@1.6.7' });
  for (const d of report.dependents.filter((x) => x.source !== 'script')) assert.deepEqual(validate('engine-result.schema.json', d).errors, []);
  assert.deepEqual(report.analysis.engineTests, [{ unit: 'api:src/orders/new.test.ts', source: 'engine', engine: 'codegraph@1.6.7' }, { unit: 'api:src/orders/service.test.ts', source: 'both', engine: 'codegraph@1.6.7' }]);
  for (const x of report.analysis.engineTests) assert.deepEqual(validate('engine-result.schema.json', x).errors, []);
  assert.equal('engineConflicts' in report.analysis, false);
  // The engine never changes what the script decided: flows, repos and gaps stay.
  const plain = analyzeImpact({ repos, base: 'main', head: 'feature', systemMap: IMPACT_MAP, run, now: NOW });
  assert.deepEqual([report.flowsAtRisk, report.repos, report.gaps, report.touched], [plain.flowsAtRisk, plain.repos, plain.gaps, plain.touched]);
  // Every spawn: telemetry off; the index lives in the data dir and the repo stays clean.
  const cgCalls = calls.filter((c) => c.name === 'codegraph');
  assert.ok(cgCalls.length > 3 && cgCalls.every((c) => c.opts.env.CODEGRAPH_TELEMETRY === '0'));
  assert.deepEqual(cgCalls.find((c) => c.args[0] === 'affected').args.slice(0, 5), ['affected', 'src/orders/other.ts', 'src/orders/service.ts', '--json', '--cross-tier']);
  assert.deepEqual(cgCalls.filter((c) => c.args[0] === 'impact').map((c) => c.args.slice(1, 4)), [['total', '--file', 'src/orders/service.ts']]);
  assert.equal(git(api, 'status', '--porcelain'), '');
  assert.ok(!fs.existsSync(path.join(api, '.codegraph')));
  const exportDir = fs.readdirSync(path.join(data, 'engines', 'codegraph', 'index'));
  assert.equal(exportDir.length, 1);
  assert.ok(fs.existsSync(path.join(data, 'engines', 'codegraph', 'index', exportDir[0], '.codegraph', 'codegraph.db')));
  // The report: added 2 (checkout, new.test.ts), confirmed 2 (charge.ts, service.test.ts), base and head recorded.
  const rep = engines.mergeReport(null, { scope: { kind: 'run', id: 'r1' }, updates: plan.updates, now: NOW });
  const im = rep.engines[0].callSites.impact;
  assert.deepEqual([im.status, im.added.count, im.confirmed.count, im.contradicted.count, im.scriptOnly, im.base, im.head, im.repos], ['ran', 2, 2, 0, 0, 'main', 'feature', ['api']]);
  assert.deepEqual(im.time, { indexMs: 100, queryMs: 100, indexBytes: 50 });
  engines.joinCost(rep, fixture('ledger.json'));
  assert.deepEqual(im.cost.byTask, [{ role: 'impact-analyst', taskId: 'impact', tokens: 2500, usd: 0.5 }, { role: 'impact-analyst', taskId: null, tokens: 500, usd: 0.25 }]);
  assert.deepEqual([im.cost.share, im.cost.tokens, im.cost.usd, im.cost.entries], [0.5, 3000, 0.75, 2]);
  assert.deepEqual(validate('engine-report.schema.json', rep).errors, []);

  // A second run at the same commit reuses the index (no init); with jest installed, jest wins over the engine's extra test.
  fs.mkdirSync(path.join(api, 'node_modules', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(api, 'node_modules', '.bin', 'jest'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(api, '.gitignore'), 'node_modules\n');
  git(api, 'add', '.gitignore');
  git(api, 'commit', '-q', '-m', 'ignore');
  const jestRun = (cmd, args, opts) => (path.basename(cmd) === 'jest' ? ok(args.some((a) => a.endsWith('service.ts')) ? `${path.join(opts.cwd, 'src/orders/service.test.ts')}\n` : '') : run(cmd, args, opts));
  const before = calls.filter((c) => c.args[0] === 'init').length;
  const p2 = engines.planEngines({ dataDir: data, run: jestRun, factories: factories({ cgTool: found('codegraph') }) });
  const r2 = analyzeImpact({ repos, base: 'main', head: 'feature', systemMap: IMPACT_MAP, run: jestRun, engines: p2, now: NOW });
  assert.equal(calls.filter((c) => c.args[0] === 'init').length, before, 'the same commit is not indexed again');
  assert.deepEqual(r2.analysis.engineConflicts, [{ kind: 'test', repo: 'api', unit: 'api:src/orders/new.test.ts', script: 'not related (jest --listTests --findRelatedTests)', engine: 'affected', kept: 'script', reason: 'jest ran for this repo and does not list the test', by: 'codegraph@1.6.7' }]);
  assert.deepEqual(r2.analysis.engineTests, [{ unit: 'api:src/orders/service.test.ts', source: 'both', engine: 'codegraph@1.6.7' }]);
  assert.deepEqual(validate('impact-report.schema.json', r2).errors, []);
  assert.equal(p2.updates[0].section.contradicted.count, 1);
  assert.equal(git(api, 'status', '--porcelain'), '');
});

test('impact engine failures: a broken affected call and unknown symbols are notes; a failed index is a failed engine; off skips an installed engine', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  featureBranch(root);
  const repos = ['api', 'client', 'web'].map((name) => ({ name, dir: path.join(root, name) }));
  const partial = engineRunner({ cgImpact: { impact: {} } });
  const p1 = engines.planEngines({ dataDir: path.join(root, '.d1'), run: partial.run, factories: factories({ cgTool: found('codegraph') }) });
  const r1 = analyzeImpact({ repos, base: 'main', head: 'feature', systemMap: IMPACT_MAP, run: partial.run, engines: p1, now: NOW });
  assert.equal('engineTests' in r1.analysis, false);
  assert.deepEqual(p1.updates[0].section.notes, ['api: codegraph affected failed: affected broke', 'api: codegraph impact total failed: unreadable output: no JSON in output']);
  assert.ok(r1.dependents.every((d) => d.source === 'script'));
  const bad = engineRunner({ failInit: true });
  const p2 = engines.planEngines({ dataDir: path.join(root, '.d2'), run: bad.run, factories: factories({ cgTool: found('codegraph') }) });
  const r2 = analyzeImpact({ repos, base: 'main', head: 'feature', systemMap: IMPACT_MAP, run: bad.run, engines: p2, now: NOW });
  assert.deepEqual(r2.analysis.engines, [{ id: 'codegraph', version: '1.6.7', status: 'failed', reason: 'index failed: api: codegraph init: init broke' }]);
  assert.ok(r2.dependents.every((d) => !('source' in d)));
  assert.ok(!fs.existsSync(path.join(root, '.d2', 'engines', 'codegraph', 'index')) || fs.readdirSync(path.join(root, '.d2', 'engines', 'codegraph', 'index')).length === 0);
  const off = engineRunner({ cgImpact: fixture('codegraph-impact.json') });
  const p3 = engines.planEngines({ config: { engines: { impact: 'off' } }, dataDir: path.join(root, '.d3'), run: off.run, factories: factories({ cgTool: found('codegraph') }) });
  const r3 = analyzeImpact({ repos, base: 'main', head: 'feature', systemMap: IMPACT_MAP, run: off.run, engines: p3, now: NOW });
  assert.equal(off.calls.filter((c) => c.name === 'codegraph').length, 0, 'codegraph is never spawned when engines.impact is off');
  assert.deepEqual(r3.analysis.engines, []);
  assert.deepEqual(p3.updates.map((u) => [u.section.status, u.section.reason]), [['off', 'engines.impact is off in the org config']]);
  const wrong = engineRunner({ cgVersion: '2.0.0' });
  const p4 = engines.planEngines({ dataDir: path.join(root, '.d4'), run: wrong.run, factories: factories({ cgTool: found('codegraph') }) });
  const r4 = analyzeImpact({ repos, base: 'main', head: 'feature', systemMap: IMPACT_MAP, run: wrong.run, engines: p4, now: NOW });
  assert.deepEqual(r4.analysis.engines, [{ id: 'codegraph', version: '1.6.7', status: 'unavailable', reason: 'version mismatch: found 2.0.0, pinned 1.6.7' }]);
  // A missing ref: the export fails and is recorded per repo.
  const cgEngine = cg.create({ run: engineRunner().run, dataDir: path.join(root, '.d5'), resolve: found('codegraph') });
  cgEngine.available({});
  const idx = cgEngine.index({ repos: [{ name: 'api', dir: path.join(root, 'api'), ref: 'nope' }] });
  assert.deepEqual([idx.indexed, idx.failed.map((f) => f.repo)], [[], ['api']]);
  assert.deepEqual(cgEngine.impact({ repo: 'web', files: ['a.ts'] }), { files: [], symbols: [], tests: [], notes: [] });
  assert.deepEqual(cgEngine.flows({ repo: 'web' }), []);
});

test('codegraph helpers: changed symbols from a diff, declarations, export, sizes', (t) => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts', 'index 1..2 100644', '--- a/src/a.ts', '+++ b/src/a.ts',
    '@@ -1,2 +1,2 @@ export class Orders {', '-  total(a: number) {', '+  total(a: number, b = 1) {', '--- not a header inside a hunk',
    '@@ -9 +9 @@', '+export const load = async (id) => id;', '+if (x) {',
    'diff --git a/src/gone.ts b/src/gone.ts', '--- a/src/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-export default function removed() {}',
    'diff --git a/README.md b/README.md', '--- a/README.md', '+++ b/README.md', '@@ -1 +1 @@', '-function inDocs() {}',
  ].join('\n');
  assert.deepEqual(cg.changedSymbols(diff), [{ file: 'src/a.ts', name: 'Orders' }, { file: 'src/a.ts', name: 'total' }, { file: 'src/a.ts', name: 'load' }, { file: 'src/gone.ts', name: 'removed' }]);
  assert.equal(cg.declaredName('  for (const x of y) {'), null);
  assert.equal(cg.declaredName('export abstract class Base<T> {'), 'Base');
  assert.equal(cg.changedSymbols(Array.from({ length: 30 }, (_, i) => `diff --git a/f.ts b/f.ts\n--- a/f.ts\n+++ b/f.ts\n@@ -1 +1 @@\n+function f${i}() {}`).join('\n')).length, cg.MAX_SYMBOLS);
  const dir = tmpProject(t);
  assert.equal(cg.dirSize(path.join(dir, 'none')), 0);
  fs.writeFileSync(path.join(dir, 'f'), 'abc');
  assert.ok(cg.dirSize(dir) >= 3);
  assert.throws(() => cg.exportTree(dir, 'HEAD', path.join(dir, 'out'), { git: () => { throw new Error('not a git repo'); } }), /not a git repo/);
  assert.ok(!fs.existsSync(path.join(dir, 'out.tar')));
});

test('report: sections of other call sites stay; the engine status is the best of its call sites; ledger reading', (t) => {
  const dir = tmpProject(t);
  const entry = { id: 'codegraph', version: '1.6.7', status: 'ran' };
  const ran = engines.section({ status: 'ran', items: [{ kind: 'test', path: 't.ts', verdict: 'added' }], now: NOW });
  const skipped = engines.section({ status: 'skipped', reason: 'no diff', now: NOW });
  let r = engines.mergeReport(null, { scope: { kind: 'onboarding', id: 'shop' }, updates: [{ entry, callSite: 'flows', section: ran }], now: NOW });
  r = engines.mergeReport(r, { scope: { kind: 'run', id: 'r1' }, updates: [{ entry: { ...entry, status: 'skipped' }, callSite: 'impact', section: skipped }], now: NOW });
  assert.deepEqual([r.scope, r.engines[0].status, Object.keys(r.engines[0].callSites), 'reason' in r.engines[0]], [{ kind: 'run', id: 'r1' }, 'ran', ['flows', 'impact'], false]);
  const r2 = engines.mergeReport({ version: 0 }, { scope: { kind: 'run', id: 'r2' }, updates: [{ entry: { ...entry, status: 'unavailable', found: '1.0.0' }, callSite: 'impact', section: engines.section({ status: 'unavailable', reason: 'version mismatch', now: NOW }) }], now: NOW });
  assert.deepEqual([r2.engines[0].status, r2.engines[0].reason, r2.engines[0].found], ['unavailable', 'version mismatch', '1.0.0']);
  assert.equal(engines.section({ status: 'ran', items: Array.from({ length: 25 }, (_, i) => ({ kind: 'file', path: `f${i}`, verdict: 'added' })) }).added.examples.length, engines.MAX_EXAMPLES);
  assert.equal(engines.readLedger(null), null);
  assert.equal(engines.readLedger(path.join(dir, 'none.jsonl')), null);
  fs.writeFileSync(path.join(dir, 'l.jsonl'), '{"role":"impact-analyst","usd":1}\nnot json\n\n');
  assert.deepEqual(engines.readLedger(path.join(dir, 'l.jsonl')), [{ role: 'impact-analyst', usd: 1 }]);
  // A ran section with nothing in the merged output: share 0.
  const empty = engines.mergeReport(null, { scope: { kind: 'run', id: 'r3' }, updates: [{ entry, callSite: 'impact', section: engines.section({ status: 'ran', now: NOW }) }], now: NOW });
  engines.joinCost(empty, [{ role: 'impact-analyst', inputTokens: 10, outputTokens: 0, usd: 1 }]);
  assert.deepEqual([empty.engines[0].callSites.impact.cost.share, empty.engines[0].callSites.impact.cost.usd], [0, 0]);
  assert.deepEqual(validate('engine-report.schema.json', empty).errors, []);
});

test('impact engine: a repo that cannot be indexed is named in the reason while the others are used', () => {
  const stub = () => ({
    available: () => ({ ok: true, found: true, version: '1.6.7' }),
    index: () => ({ indexed: ['api'], failed: [{ repo: 'web', reason: 'export failed' }], indexBytes: 7 }),
    impact: () => ({ files: [{ path: 'src/lone.ts' }], symbols: [], tests: [] }),
  });
  const plan = engines.planEngines({ dataDir: '/nonexistent', factories: { codegraph: stub }, clock: stepClock() });
  const touched = new Map([['api:src/a.ts', {}], ['web:src/b.ts', {}]]);
  const r = engines.impactEngines(plan, { repos: [{ name: 'api', dir: '/x/api' }, { name: 'web', dir: '/x/web' }], changed: { api: ['src/a.ts'], web: ['src/b.ts'] }, base: 'main', head: 'feature', touched, deps: [], testsOf: new Map(), jestRepos: new Set() });
  assert.deepEqual(r.engines, [{ id: 'codegraph', version: '1.6.7', status: 'ran', reason: 'not indexed: web: export failed' }]);
  assert.deepEqual(r.added, [{ unit: 'api:src/lone.ts', of: 'api:src/a.ts', via: 'code', level: 'indirect', risk: 'low', tests: [], source: 'engine', engine: 'codegraph@1.6.7' }]);
  assert.deepEqual(plan.updates[0].section.time, { indexMs: 100, queryMs: 100, indexBytes: 7 });
});

test('codegraph impact: a very large diff is cut to the first files, with a note', (t) => {
  const dir = tmpProject(t);
  const target = path.join(dir, 'export');
  const files = Array.from({ length: cg.MAX_FILES + 2 }, (_, i) => `src/f${i}.ts`);
  for (const f of files) { fs.mkdirSync(path.dirname(path.join(target, f)), { recursive: true }); fs.writeFileSync(path.join(target, f), 'export const a = 1;\n'); }
  const calls = [];
  const run = (cmd, args) => { calls.push(args); return args[0] === 'version' ? ok('1.6.7') : ok('{"affectedTests":[]}'); };
  const gitStub = (d, args) => (args[0] === 'rev-parse' ? 'a'.repeat(40) : '');
  const engine = cg.create({ run, dataDir: dir, git: gitStub, resolve: found('codegraph') });
  engine.available({});
  // A ready index for the repo (marker present): no export, no init.
  const root = path.join(dir, 'codegraph', 'index');
  fs.mkdirSync(root, { recursive: true });
  const idx = engine.index({ repos: [{ name: 'big', dir: target }] });
  assert.deepEqual(idx.failed.map((f) => f.repo), ['big']); // the stub git cannot archive: recorded, not thrown
  assert.deepEqual(fs.readdirSync(root), [], 'a failed export leaves nothing behind');
  const exportDir = path.join(root, `big-${crypto.createHash('sha256').update(path.resolve(target)).digest('hex').slice(0, 8)}-${'a'.repeat(12)}`);
  fs.mkdirSync(exportDir, { recursive: true });
  fs.cpSync(target, exportDir, { recursive: true });
  fs.writeFileSync(path.join(exportDir, '.b2a-indexed'), 'a\n');
  const again = engine.index({ repos: [{ name: 'big', dir: target }] });
  assert.deepEqual(again.indexed, ['big']);
  const res = engine.impact({ repo: 'big', dir: target, base: 'main', head: 'feature', files });
  assert.deepEqual(res.notes, [`big: ${cg.MAX_FILES + 2} changed code files, the engine was given the first ${cg.MAX_FILES}`]);
  assert.equal(calls.find((a) => a[0] === 'affected').length, cg.MAX_FILES + 5);
});

test('router flows: a UI repo that cannot be indexed is named in the reason while the others give flows', () => {
  const stub = () => ({
    available: () => ({ ok: true, found: true, version: '1.6.7' }),
    index: () => ({ indexed: ['web'], failed: [{ repo: 'admin', reason: 'export failed' }], indexBytes: 0 }),
    flows: () => [{ repo: 'web', route: '/a', file: 'src/r.tsx', screen: null, navigatedFrom: [] }],
  });
  const plan = engines.planEngines({ dataDir: '/nonexistent', factories: { codegraph: stub, 'codebase-memory-mcp': (o) => cbm.create({ ...o, resolve: missing(cbm.ID) }) } });
  const r = engines.systemMapEngines(plan, { project: 'p', repos: [{ name: 'web', dir: '/x/web' }, { name: 'admin', dir: '/x/admin' }], uiRepos: ['web', 'admin'], calls: [], routes: [], specs: [], contracts: [], existingFlows: [], clientRefs: () => [] });
  assert.deepEqual(r.engines, [{ id: 'codegraph', version: '1.6.7', status: 'ran', reason: 'not indexed: admin: export failed' }]);
  assert.equal(r.uiFlows.length, 1);
});
