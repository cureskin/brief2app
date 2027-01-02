// Script-first onboarding and impact: repo facts, the system index, the impact chain, optional tools and ADRs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tmpProject, write, cli, FIX } from './helpers.mjs';
import { git, commit, json, put, identityIn, ENGINES_OFF } from './onboard-helpers.mjs';
import { scriptWorkspace, fakeBin, SPEC } from './script-fixtures.mjs';
import { repoFacts, parseJsonc, listFiles, parseSpec, specOperations } from '../lib/core/project/repo-facts.mjs';
import { methodNames, clientMethods, methodReferences, importsPackage, buildSystemIndex, scriptOwnedErrors, nxGraph } from '../lib/core/project/system-index.mjs';
import { analyzeImpact, specDiff, unitsOverlap, staticRelatedTests, relatedTests } from '../lib/core/impact/impact-analyze.mjs';
import { importGraph, loadTypeScript, resolveStatic, astGrepFacts, astGrepRules, redisPrefix } from '../lib/core/impact/code-scan.mjs';
import YAML from 'yaml';
import * as tools from '../lib/infra/tools.mjs';
import { validate } from '../lib/util/validate.mjs';
import { checkReport, analysisErrors } from '../lib/core/impact/impact.mjs';

/** A runner that answers by command name, recording calls. */
function fakeRunner(answers) {
  const calls = [];
  const run = (cmd, args, opts) => {
    calls.push([path.basename(cmd), ...args]);
    const a = answers[path.basename(cmd)];
    return typeof a === 'function' ? a(args, opts) : a ?? { code: 1, stdout: '', stderr: 'no answer' };
  };
  return { run, calls };
}

const withPath = (t, dir) => {
  const saved = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${saved}`;
  t.after(() => { process.env.PATH = saved; });
};

/** PATH with only node and git (plus `dirs`), so tools on the machine's PATH (ast-grep, sg) never leak in. */
const onlyPath = (t, ...dirs) => {
  const saved = process.env.PATH;
  const sys = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'b2a-path-'));
  fs.symlinkSync(process.execPath, path.join(sys, 'node'));
  fs.symlinkSync(tools.onPath('git'), path.join(sys, 'git'));
  process.env.PATH = [...dirs, sys].join(path.delimiter);
  t.after(() => { process.env.PATH = saved; fs.rmSync(sys, { recursive: true, force: true }); });
};

/** ast-grep scan output for the api repo: routes, collections, Redis keys, with and without metavariables. */
const astGrepMatches = (api) => [
  { ruleId: 'route-TypeScript', file: 'src/app.ts', text: "app.get('/orders/:id', h)", range: { start: { line: 4 } }, metaVariables: { single: { M: { text: 'get' }, PATH: { text: "'/orders/:id'" } } } },
  { ruleId: 'route-JavaScript', file: './src/legacy.js', text: 'router.post(`/orders`, h)', range: { start: { line: 0 } } },
  { ruleId: 'route-TypeScript', file: 'src/app.ts', text: "app.get('/orders/:id', h)", range: { start: { line: 9 } } },
  { ruleId: 'route-TypeScript', file: 'src/app.test.ts', text: "app.get('/x', h)" },
  { ruleId: 'route-TypeScript', file: 'docs/a.md', text: "app.get('/y', h)" },
  { ruleId: 'route-TypeScript', file: 'src/odd.ts', text: 'app.get(path, h)' },
  { ruleId: 'collection-TypeScript', file: path.join(api, 'src', 'models.ts'), text: "mongoose.model('Order', schema)", metaVariables: { single: { NAME: { text: "'Order'" } } } },
  { ruleId: 'collection-TypeScript', file: 'src/db.ts', text: "db.collection('orders')" },
  { ruleId: 'collection-TypeScript', file: 'src/db.ts', text: 'db.collection(name)' },
  { ruleId: 'redis-TypeScript', file: 'src/cache.ts', text: 'redis.get(`order:${id}`)', metaVariables: { single: { KEY: { text: '`order:${id}`' } } } },
  { ruleId: 'redis-TypeScript', file: 'src/cache.ts', text: "redis.set('session:abc', v)" },
  { ruleId: 'redis-TypeScript', file: 'src/cache.ts', text: "redis.get('nocolon')" },
  { ruleId: 'other-TypeScript', file: 'src/cache.ts', text: 'x' },
];

test('repoFacts: scripts, lockfile, Nx, tsconfig, test configs, workflows, ports, specs and the repo-map seed', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  const f = repoFacts(path.join(root, 'api'), { repo: 'api', defaultBranch: 'main', now: new Date('2026-12-27T00:00:00Z') });
  assert.deepEqual(validate('repo-facts.schema.json', f).errors, []);
  assert.match(f.commit, /^[a-f0-9]{40}$/);
  assert.deepEqual([f.lockfile, f.packageManager], [{ file: 'package-lock.json', type: 'npm' }, 'npm']);
  assert.deepEqual(f.nx.projects.map((p) => [p.name, p.root, p.targets]), [['api-app', 'apps/api', { build: '@nx/js:tsc', serve: 'node dist' }], ['money', 'libs/money', { test: 'inferred' }]]);
  assert.deepEqual([f.nx.targetDefaults, f.nx.plugins, f.nx.defaultBase], [['build', 'test'], ['@nx/jest/plugin', '@nx/eslint/plugin'], 'main']);
  assert.deepEqual(f.typescript[0], { path: 'tsconfig.json', strict: true, target: 'es2022', module: 'nodenext', paths: ['@shop/*'], references: ['./apps/api'] });
  assert.deepEqual(f.tests.jest, [{ path: 'jest.config.js' }]);
  const ci = f.workflows.find((w) => w.path.endsWith('ci.yml'));
  assert.deepEqual([ci.on, ci.schedule], [['push', 'pull_request', 'schedule'], ['0 3 * * *']]);
  assert.deepEqual(ci.jobs.map((j) => j.check), ['ci / test', 'lint', 'deploy', 'ci-success']);
  assert.equal(ci.jobs[0].matrix, true);
  assert.deepEqual(ci.jobs[0].runs, ['npm ci', 'npm test']);
  assert.equal(ci.jobs[2].environment, 'test');
  assert.match(f.workflows.find((w) => w.path.endsWith('broken.yml')).error, /./);
  assert.deepEqual([f.claudeMd, f.agentsMd, f.claudeRules], [['CLAUDE.md'], ['AGENTS.md'], ['.claude/rules/tests.md']]);
  assert.deepEqual(f.ports, [{ port: 3000, source: 'package.json scripts.start' }]);
  assert.deepEqual([f.languages, f.datastores, f.queues], [['TypeScript', 'JavaScript'], ['mongodb'], ['bullmq']]);
  assert.ok(f.frameworks.includes('Express') && f.frameworks.includes('Nx') && f.frameworks.includes('Jest'));
  assert.deepEqual(f.openapi[0].operations.map((o) => o.operationId), ['createOrder', 'GET /health', 'getOrder']);
  assert.ok(f.folders.some((x) => x.path === 'src/orders' && x.files === 3));
  const m = f.repoMap;
  assert.deepEqual(m.commands, { install: 'npm ci', lint: 'npm run lint', unit: 'npm test', integration: 'npm run test:integration', build: 'npm run build', start: 'npm start' });
  assert.deepEqual(m.affectedTests.map((a) => a.command), ['npx nx affected -t lint', 'npx nx affected -t typecheck', 'npx nx affected -t test', 'npx nx affected -t e2e', 'npx jest --findRelatedTests {files}', 'npx eslint {files}']);
  assert.deepEqual(m.ciChecks.filter((c) => c.workflow.endsWith('ci.yml')), [{ name: 'ci / test', workflow: '.github/workflows/ci.yml' }, { name: 'lint', workflow: '.github/workflows/ci.yml' }, { name: 'deploy', workflow: '.github/workflows/ci.yml' }, { name: 'ci-success', workflow: '.github/workflows/ci.yml', aggregate: true }]);
  assert.deepEqual(m.stack, { languages: ['TypeScript', 'JavaScript'], frameworks: f.frameworks, runtime: 'node >=22', packageManager: 'npm', buildTool: 'nx', datastores: ['mongodb'] });
  assert.equal(m.defaultBranch, 'main');

  const w = repoFacts(path.join(root, 'web'));
  assert.deepEqual([w.packageManager, w.repoMap.commands], ['pnpm', { install: 'pnpm install --frozen-lockfile', typecheck: 'pnpm typecheck', e2e: 'pnpm test:e2e', start: 'pnpm dev' }]);
  assert.deepEqual(w.tests.vitest, [{ path: 'vitest.config.ts' }, { path: 'vite.config.ts', inViteConfig: true }]);
  assert.deepEqual(w.tests.playwright, [{ path: 'playwright.config.ts', testDir: 'e2e', baseURL: 'http://localhost:4300' }]);
  assert.deepEqual(w.ports.map((p) => p.port), [4200, 4300]);
  assert.deepEqual(w.repoMap.affectedTests.map((a) => a.command), ['npx vitest related --run {files}']);
  assert.equal(w.repoMap.stack.buildTool, 'vite');
  // A GitHub remote becomes owner/repo.
  git(path.join(root, 'web'), 'remote', 'add', 'origin', 'git@github.com:example-org/shop-web.git');
  assert.equal(repoFacts(path.join(root, 'web')).repoMap.remote, 'example-org/shop-web');
});

test('repoFacts outside git: a walk that skips build output; parseJsonc and parseSpec edge cases', (t) => {
  const root = tmpProject(t);
  const dir = path.join(root, 'plain');
  write(path.join(dir, 'package.json'), JSON.stringify({ name: 'p', workspaces: { packages: ['pkgs/*'] }, jest: {}, scripts: { tsc: 'tsc' }, devDependencies: { typescript: '5' } }));
  write(path.join(dir, 'tsconfig.json'), '{ "compilerOptions": { "strict": false } }');
  write(path.join(dir, 'node_modules/x/index.js'), 'x');
  write(path.join(dir, 'dist/a.js'), 'x');
  write(path.join(dir, 'src/a.py'), 'x');
  write(path.join(dir, 'turbo.json'), '{}');
  assert.deepEqual(listFiles(dir), ['package.json', 'src/a.py', 'tsconfig.json', 'turbo.json']);
  const f = repoFacts(dir);
  assert.equal(f.commit, null);
  assert.deepEqual([f.packageManager, f.lockfile, f.packages[0].workspaces, f.tests.jest], ['npm', null, ['pkgs/*'], [{ path: 'package.json', inPackageJson: true }]]);
  assert.deepEqual(f.repoMap.commands, { typecheck: 'npm run tsc' });
  assert.equal(f.repoMap.stack.buildTool, 'turbo');
  assert.deepEqual(f.repoMap.affectedTests.map((a) => a.kind), ['unit', 'typecheck']);
  assert.deepEqual(parseJsonc('{ "a": "x // not a comment", /* c */ "b": [1, 2,], }'), { a: 'x // not a comment', b: [1, 2] });
  assert.deepEqual(parseJsonc('{ "s": "q\\"uote" }'), { s: 'q"uote' });
  assert.equal(parseSpec('a: 1', 'x.yaml'), null);
  assert.equal(parseSpec('{', 'x.json'), null);
  assert.equal(parseSpec(null), null);
  assert.deepEqual(specOperations(parseSpec(SPEC, 'o.yaml')).find((o) => o.noOperationId), { operationId: 'GET /health', method: 'get', path: '/health', noOperationId: true });
  fs.mkdirSync(path.join(root, 'none-yet'));
  const empty = repoFacts(path.join(root, 'none-yet'), { git: () => { throw new Error('x'); } });
  assert.deepEqual([empty.fileCount, empty.packageManager, empty.repoMap.stack.languages], [0, null, ['unknown']]);
});

test('client methods and call sites: generated declarations, package imports, comments ignored', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  const repos = ['api', 'client', 'web'].map((name) => ({ name, dir: path.join(root, name), packages: repoFacts(path.join(root, name)).packages }));
  assert.deepEqual(methodNames('get-order'), ['getOrder']);
  assert.deepEqual(methodNames('GetOrder'), ['GetOrder', 'getOrder']);
  assert.deepEqual(methodNames('GET /x'), ['gETX']);
  const ms = clientMethods(repos, ['getOrder', 'createOrder', 'missingOp']);
  assert.deepEqual(ms.map((m) => [m.operationId, m.repo, m.file, m.method, m.package]), [
    ['createOrder', 'client', 'src/generated/api.ts', 'createOrder', '@shop/api-client'],
    ['getOrder', 'client', 'src/generated/api.ts', 'getOrder', '@shop/api-client'],
  ]);
  assert.deepEqual(clientMethods(repos, []), []);
  const refs = methodReferences(repos, ms);
  assert.deepEqual(refs.map((r) => [r.repo, r.file, r.method, r.lines]), [['web', 'src/checkout/summary.tsx', 'getOrder', [4]]]);
  assert.ok(importsPackage("const x = require('@shop/api-client/sub');", '@shop/api-client'));
  assert.ok(importsPackage("import '@shop/api-client';", '@shop/api-client'));
  assert.ok(!importsPackage("import x from '@shop/api-client-other';", '@shop/api-client'));
});

test('buildSystemIndex: nx graph, import graph, ast-grep, contracts, clients, stores, deployments; script-owned parts', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  const api = path.join(root, 'api');
  onlyPath(t);
  // Local tool binaries (the runner is faked, but resolution needs them to exist).
  fakeBin(path.join(api, 'node_modules', '.bin'), 'nx');
  fakeBin(path.join(api, 'node_modules', '.bin'), 'ast-grep');
  write(path.join(api, '.gitignore'), 'node_modules\n');
  // Three modules and the test import the order service: a shared unit (static import scan, no typescript installed).
  write(path.join(api, 'src/a.ts'), "import { total } from './orders/service';\n");
  write(path.join(api, 'src/b.ts'), "import { total } from './orders/service.js';\nimport express from 'express';\n");
  write(path.join(api, 'src/c.ts'), "const s = require('./orders/service');\nconst t = require('./missing');\n");
  const graph = { graph: { nodes: { 'api-app': { name: 'api-app', type: 'app', data: { root: 'apps/api' } }, money: { name: 'money', type: 'lib', data: { root: 'libs/money' } } },
    dependencies: { 'api-app': [{ source: 'api-app', target: 'money' }, { source: 'api-app', target: 'npm:express' }], money: [] } } };
  const { run, calls } = fakeRunner({
    nx: (args) => { fs.writeFileSync(args.find((a) => a.startsWith('--file=')).slice(7), JSON.stringify(graph)); return { code: 0, stdout: '' }; },
    'ast-grep': (args, opts) => (args[0] === 'scan' && opts.cwd === api ? { code: 0, stdout: JSON.stringify(astGrepMatches(api)) } : { code: 2, stderr: 'bad call' }),
  });
  const repos = ['api', 'client', 'web'].map((name) => ({ name, dir: path.join(root, name), facts: repoFacts(path.join(root, name)) }));
  const existing = { repos: [{ name: 'web', role: 'storefront', summary: 'kept' }], flows: [{ id: 'FLOW-001', name: 'Checkout', paths: ['web:src/checkout/**'] }] };
  const { index, systemMap } = buildSystemIndex({ project: 'shop', repos, existing, run, now: new Date('2026-12-27T00:00:00Z') });
  assert.deepEqual(validate('system-index.schema.json', index).errors, []);
  assert.deepEqual(validate('system-map.schema.json', systemMap).errors, []);
  assert.deepEqual(calls.map((c) => c.slice(0, 3)), [['nx', 'graph', calls[0][2]], ['ast-grep', 'scan', '--inline-rules']]);
  assert.deepEqual(index.tools.map((x) => [x.tool, x.repo, x.status, x.via ?? x.reason]), [
    ['nx graph', 'api', 'ran', 'local'], ['import graph', 'api', 'ran', 'static import scan'], ['ast-grep', 'api', 'ran', 'local'],
    ['import graph', 'client', 'ran', 'static import scan'], ['ast-grep', 'client', 'unavailable', "ast-grep: neither ast-grep nor sg (ast-grep) in the repo's node_modules/.bin or on PATH"],
    ['import graph', 'web', 'ran', 'static import scan'], ['ast-grep', 'web', 'unavailable', index.tools.at(-1).reason],
  ]);
  assert.deepEqual(index.imports.api, { via: 'static import scan', modules: 8 });
  assert.deepEqual(index.astGrep.api.collections, ['Order', 'orders']);
  assert.deepEqual(systemMap.routes, [
    { repo: 'api', method: 'POST', path: '/orders', file: 'src/legacy.js', line: 1 },
    { repo: 'api', method: 'GET', path: '/orders/:id', file: 'src/app.ts', line: 10 },
  ]);
  assert.deepEqual(systemMap.repos, [{ name: 'api', role: 'api' }, { name: 'client', role: 'generated client' }, { name: 'web', role: 'storefront', summary: 'kept' }]);
  assert.deepEqual(systemMap.contracts, [{ id: 'CON-api', kind: 'openapi', owner: 'api', source: 'openapi/openapi.yaml', consumers: ['client', 'web'], generatedClients: [{ repo: 'client', package: '@shop/api-client' }], operations: ['createOrder', 'GET /health', 'getOrder'] }]);
  assert.deepEqual(systemMap.calls.map((c) => [c.from, c.to, c.contract]), [['client', 'api', 'CON-api'], ['web', 'api', 'CON-api']]);
  assert.deepEqual(systemMap.dependencyIndex, [
    { unit: 'api:libs/money/**', kind: 'code', dependents: ['api:apps/api/**'] },
    { unit: 'api:openapi/openapi.yaml', kind: 'contract', dependents: ['client:src/generated/api.ts', 'web:src/checkout/summary.tsx'] },
    { unit: 'api:src/orders/service.ts', kind: 'code', dependents: ['api:src/a.ts', 'api:src/b.ts', 'api:src/c.ts', 'api:src/orders/service.test.ts'] },
  ]);
  assert.deepEqual(systemMap.dataStores, [
    { id: 'mongodb', kind: 'mongodb', readers: ['api'], writers: ['api'], entities: ['Order', 'orders'] },
    { id: 'redis', kind: 'redis', readers: ['api'], writers: ['api'], entities: ['order:', 'session:'] },
  ]);
  assert.deepEqual(systemMap.queues, [{ id: 'bullmq', kind: 'bullmq', producers: ['api'], consumers: ['api'] }]);
  assert.deepEqual(systemMap.deployments, [{ repo: 'api', environment: 'test', how: '.github/workflows/ci.yml job deploy', trigger: 'push, pull_request, schedule' }]);
  assert.deepEqual(systemMap.jobs, [{ id: 'api:.github/workflows/ci.yml', repo: 'api', kind: 'cron', schedule: '0 3 * * *' }]);
  assert.deepEqual(systemMap.flows, existing.flows);
  assert.deepEqual(scriptOwnedErrors(systemMap, index), []);
  assert.match(scriptOwnedErrors({ ...systemMap, calls: [] }, index)[0], /system-map.json calls differs/);
  assert.match(scriptOwnedErrors({ ...systemMap, routes: [] }, index)[0], /system-map.json routes differs/);
  // Without the repo's tools: unavailable or failed, recorded, never fatal; without ast-grep no routes or entities.
  const failing = fakeRunner({ nx: { code: 1, stderr: 'Cannot find project graph' }, 'ast-grep': { code: 0, stdout: 'not json' } });
  const r2 = buildSystemIndex({ project: 'shop', repos, run: failing.run });
  assert.deepEqual(r2.index.tools.filter((x) => x.repo === 'api' && x.status !== 'ran').map((x) => [x.tool, x.reason]), [['nx graph', 'Cannot find project graph'], ['ast-grep', 'unreadable output: no JSON in output']]);
  assert.equal(r2.systemMap.repos.find((r) => r.name === 'web').role, 'ui');
  assert.deepEqual([r2.systemMap.routes, r2.index.astGrep, r2.systemMap.dataStores.map((x) => x.entities)], [undefined, undefined, [undefined]]);
  assert.deepEqual(validate('system-map.schema.json', r2.systemMap).errors, []);
  assert.equal(nxGraph(path.join(root, 'web')).status, 'unavailable');
});

test('importGraph: the repo\'s TypeScript compiler API with tsconfig paths, else the static scan', (t) => {
  const root = tmpProject(t);
  const dir = path.join(root, 'ts-repo');
  write(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@app/*': ['src/*'] } } }));
  write(path.join(dir, 'src/money.ts'), 'export const round = (x: number) => x;\n');
  write(path.join(dir, 'src/a.ts'), "import { round } from '@app/money';\nimport _ from 'lodash';\n");
  write(path.join(dir, 'src/b.ts'), "import { round } from './money';\n");
  write(path.join(dir, 'src/types.d.ts'), "import './money';\n");
  const files = listFiles(dir);
  // Static scan: relative imports only; the path alias is not resolved.
  assert.equal(loadTypeScript(dir), null);
  assert.deepEqual(importGraph(dir, files), { via: 'static import scan', modules: 3, dependents: { 'src/money.ts': ['src/b.ts'] } });
  // A stub of the typescript package in the repo's node_modules (the plugin itself has no typescript dependency).
  write(path.join(dir, 'node_modules/typescript/package.json'), '{ "name": "typescript", "main": "index.js" }');
  write(path.join(dir, 'node_modules/typescript/index.js'), `const fs = require('fs'); const path = require('path');
exports.ModuleResolutionKind = { Node10: 2 };
exports.sys = { readFile: (f) => fs.readFileSync(f, 'utf8'), fileExists: (f) => fs.existsSync(f) };
exports.readConfigFile = (f, read) => ({ config: JSON.parse(read(f)) });
exports.parseJsonConfigFileContent = (cfg, sys, dir) => ({ options: { ...cfg.compilerOptions, baseUrl: path.join(dir, cfg.compilerOptions.baseUrl) } });
exports.preProcessFile = (text) => ({ importedFiles: [...text.matchAll(/from '([^']+)'|import '([^']+)'/g)].map((m) => ({ fileName: m[1] || m[2] })) });
exports.resolveModuleName = (spec, from, o) => {
  if (spec === 'lodash') return { resolvedModule: { resolvedFileName: path.join(o.baseUrl, 'node_modules/lodash/index.js'), isExternalLibraryImport: true } };
  const alias = spec.startsWith('@app/') ? path.join(o.baseUrl, 'src', spec.slice(5)) : path.join(path.dirname(from), spec);
  return fs.existsSync(alias + '.ts') ? { resolvedModule: { resolvedFileName: alias + '.ts' } } : {};
};
`);
  const ts = loadTypeScript(dir);
  assert.equal(typeof ts.resolveModuleName, 'function');
  assert.deepEqual(importGraph(dir, files), { via: 'typescript compiler API', modules: 3, dependents: { 'src/money.ts': ['src/a.ts', 'src/b.ts'] } });
  // No tsconfig: default options; a compiler API that throws falls back to the static scan with the reason.
  fs.rmSync(path.join(dir, 'tsconfig.json'));
  assert.deepEqual(importGraph(dir, files, { ts: { ...ts, ModuleResolutionKind: { NodeJs: 2 }, resolveModuleName: (s, f) => ts.resolveModuleName(s, f, { baseUrl: dir }) } }).dependents, { 'src/money.ts': ['src/a.ts', 'src/b.ts'] });
  const broken = importGraph(dir, files, { ts: { ...ts, preProcessFile: () => { throw new Error('bad ts'); } } });
  assert.deepEqual([broken.via, broken.reason, broken.dependents], ['static import scan', 'typescript compiler API failed: bad ts', { 'src/money.ts': ['src/b.ts'] }]);
  const brokenDir = path.join(root, 'broken-ts');
  write(path.join(brokenDir, 'node_modules/typescript/package.json'), '{ "name": "typescript", "main": "index.js" }');
  write(path.join(brokenDir, 'node_modules/typescript/index.js'), "throw new Error('broken install');\n");
  assert.equal(loadTypeScript(brokenDir), null);
  // Static resolution: extensions, /index, `.js` naming a `.ts`, bare specifiers ignored.
  const set = new Set(['src/x.ts', 'src/lib/index.tsx', 'src/y.mjs']);
  assert.deepEqual(['./x', './x.js', './lib', './y.mjs', 'react', './nope'].map((s) => resolveStatic('src/a.ts', s, set)), ['src/x.ts', 'src/x.ts', 'src/lib/index.tsx', 'src/y.mjs', null, null]);
});

test('ast-grep: optional detection (sg must be ast-grep), inline rules, routes, collections and Redis prefixes', (t) => {
  const root = tmpProject(t);
  const repo = path.join(root, 'repo');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(repo, { recursive: true });
  onlyPath(t, bin);
  // Nothing installed: unavailable, and astGrepFacts records it without running anything.
  assert.match(tools.resolveAstGrep(repo).unavailable, /neither ast-grep nor sg/);
  assert.equal(astGrepFacts(repo, { tool: tools.resolveAstGrep(repo) }).status, 'unavailable');
  // `sg` on PATH that is not ast-grep (the shadow-utils group command) is ignored; one that is, is used.
  fakeBin(bin, 'sg', { stdout: 'Usage: sg group [[-c] command]\n', exit: 1 });
  assert.match(tools.resolveAstGrep(repo).unavailable, /neither/);
  fakeBin(bin, 'sg', { stdout: 'ast-grep 0.39.5\n' });
  assert.deepEqual(tools.resolveAstGrep(repo), { cmd: path.join(bin, 'sg'), args: [], via: 'path' });
  // ast-grep itself (repo-local first) is used without a version check.
  fakeBin(path.join(repo, 'node_modules', '.bin'), 'ast-grep', { stdout: JSON.stringify(astGrepMatches(repo)) });
  const tool = tools.resolveAstGrep(repo, { run: () => { throw new Error('no version check for ast-grep'); } });
  assert.equal(tool.via, 'local');
  const real = astGrepFacts(repo, { tool });
  assert.deepEqual(real.data, {
    routes: [{ method: 'POST', path: '/orders', file: 'src/legacy.js', line: 1 }, { method: 'GET', path: '/orders/:id', file: 'src/app.ts', line: 10 }],
    collections: ['Order', 'orders'], redisPrefixes: ['order:', 'session:'],
  });
  // No matches (exit 1, empty output) and a non-array answer are empty results, not failures.
  for (const stdout of ['', '{}']) assert.deepEqual(astGrepFacts(repo, { tool, run: () => ({ code: 1, stdout }) }).data, { routes: [], collections: [], redisPrefixes: [] });
  assert.equal(astGrepFacts(repo, { tool, run: () => ({ code: 2, stderr: 'error: bad rule' }) }).reason, 'error: bad rule');
  // The rules: one per language and kind, valid YAML with metavariable constraints.
  const docs = YAML.parseAllDocuments(astGrepRules()).map((d) => d.toJSON());
  assert.deepEqual(docs.map((d) => d.id), ['TypeScript', 'Tsx', 'JavaScript'].flatMap((l) => ['route', 'collection', 'redis'].map((k) => `${k}-${l}`)));
  assert.ok(new RegExp(docs[0].constraints.M.regex).test('patch') && !new RegExp(docs[0].constraints.M.regex).test('use'));
  assert.ok(new RegExp(docs[2].constraints.KEY.regex).test('`order:${id}`') && !new RegExp(docs[2].constraints.KEY.regex).test("'/orders'"));
  assert.deepEqual(['user:${id}', 'a:b:${x}:c', 'session:abc', 'nocolon', '${p}:x'].map(redisPrefix), ['user:', 'a:b:', 'session:', '', '']);
});

test('tools: PATH and local lookup, resolution order, nothing fetched, failures and banners', (t) => {
  const root = tmpProject(t);
  const bin = path.join(root, 'bin');
  fakeBin(bin, 'sometool', { stdout: 'ok' });
  write(path.join(bin, 'notexec'), 'x');
  assert.equal(tools.onPath('sometool', bin), path.join(bin, 'sometool'));
  assert.equal(tools.onPath('notexec', bin), null);
  assert.equal(tools.onPath('nothing', ''), null);
  withPath(t, bin);
  assert.equal(tools.resolveTool('sometool').via, 'path');
  assert.match(tools.resolveTool('nx', { repoDir: root, allowPath: false }).unavailable, /nx: not in .*node_modules.*\.bin$/);
  assert.match(tools.resolveTool('missing-tool', { repoDir: root }).unavailable, /missing-tool: not in .*, not on PATH$/);
  assert.equal(tools.resolveTool('missing-tool').unavailable, 'missing-tool: not on PATH');
  assert.deepEqual(Object.keys(tools.PINNED), ['codebase-memory-mcp', 'codegraph']); // only the optional engines are pinned (ADR-029)
  const real = tools.runTool(tools.resolveTool('sometool'), [], {});
  assert.deepEqual([real.status, real.data], ['ran', 'ok']);
  assert.equal(tools.runTool({ unavailable: 'gone' }, []).status, 'unavailable');
  assert.equal(tools.runTool({ cmd: path.join(root, 'missing-binary'), args: [], via: 'path' }, []).status, 'failed');
  assert.deepEqual(tools.parseJsonOutput('> nx\n[1,2]'), [1, 2]);
  assert.throws(() => tools.parseJsonOutput('nothing'), /no JSON/);
  assert.equal(tools.TOOL_ENV.NX_DAEMON, 'false');
});

/** api on branch feature: getOrder changed, createOrder removed, service.ts changed. */
function featureBranch(root) {
  const api = path.join(root, 'api');
  git(api, 'checkout', '-q', '-b', 'feature');
  const spec = SPEC.replace('      operationId: getOrder\n', '      operationId: getOrder\n      deprecated: true\n').replace(/ {2}\/orders:\n {4}post:\n {6}operationId: createOrder\n {6}responses: \{ "201": \{ description: created \} \}\n/, '');
  commit(api, { 'openapi/openapi.yaml': spec, 'src/orders/service.ts': 'export function total(a: number) { return a * 2; }\n', 'src/orders/other.ts': 'export const x = 2;\n', 'README.md': 'x\n' });
  git(api, 'checkout', '-q', 'main');
  return api;
}

const SYSTEM_MAP = {
  version: 1, project: 'shop', repos: [], calls: [], contracts: [{ id: 'CON-api', kind: 'openapi', owner: 'api', source: 'openapi/openapi.yaml', consumers: ['web'], operations: ['getOrder', 'createOrder'] }],
  dataStores: [], queues: [],
  dependencyIndex: [{ unit: 'api:src/orders/**', kind: 'code', dependents: ['api:src/payments/charge.ts'] }],
  flows: [
    { id: 'FLOW-001', name: 'Checkout', entryPoints: ['web:src/checkout/summary.tsx'], paths: ['web:src/checkout/**', 'api:src/orders/**'], tests: ['web:e2e/checkout.spec.ts'] },
    { id: 'FLOW-002', name: 'Home', paths: ['web:src/home.tsx'] },
    { id: 'FLOW-003', name: 'Payments', paths: ['api:src/payments/**'] },
  ],
};

test('analyzeImpact: diff, breaking spec diff, client methods, call sites, nx affected, related tests, flows, gaps', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  const api = featureBranch(root);
  fakeBin(path.join(api, 'node_modules', '.bin'), 'nx');
  fakeBin(path.join(api, 'node_modules', '.bin'), 'jest');
  const { run, calls } = fakeRunner({
    nx: { code: 0, stdout: JSON.stringify(['api-app', 'money']) },
    jest: (args, opts) => ({ code: 0, stdout: args.some((a) => a.endsWith('service.ts')) ? `${path.join(opts.cwd, 'src/orders/service.test.ts')}\n` : '' }),
  });
  const repos = ['api', 'client', 'web'].map((name) => ({ name, dir: path.join(root, name) }));
  const report = analyzeImpact({ repos, base: 'main', head: 'feature', systemMap: SYSTEM_MAP, request: 'Deprecate getOrder', depth: 'small', run, now: new Date('2026-12-27T00:00:00Z') });
  assert.deepEqual(validate('impact-report.schema.json', report).errors, []);
  assert.deepEqual(checkReport(report, { systemMap: SYSTEM_MAP, repos: ['api', 'client', 'web'] }), []);
  assert.deepEqual(report.analysis.changedFiles, { api: ['README.md', 'openapi/openapi.yaml', 'src/orders/other.ts', 'src/orders/service.ts'] });
  // getOrder is only deprecated (compatible); createOrder is removed (breaking).
  assert.deepEqual(report.analysis.operations, { changed: ['createOrder', 'getOrder'], breaking: ['createOrder'] });
  assert.match(report.touched.find((x) => x.unit === 'api:openapi/openapi.yaml').why, /OpenAPI operations changed: createOrder, getOrder \(removed: createOrder\); breaking: createOrder: operation removed$/);
  assert.deepEqual(report.touched.find((x) => x.unit === 'api:src/orders/service.ts').tests, ['api:src/orders/service.test.ts']);
  const dep = (u) => report.dependents.find((d) => d.unit === u);
  assert.deepEqual(dep('client:src/generated/api.ts#getOrder'), { unit: 'client:src/generated/api.ts#getOrder', of: 'api:openapi/openapi.yaml', via: 'contract', level: 'direct', risk: 'medium', mayChange: true, tests: [] });
  assert.deepEqual(dep('client:src/generated/api.ts#createOrder').risk, 'high');
  assert.deepEqual(dep('web:src/checkout/summary.tsx#getOrder'), { unit: 'web:src/checkout/summary.tsx#getOrder', of: 'api:openapi/openapi.yaml', via: 'contract', level: 'indirect', risk: 'medium', tests: ['web:src/checkout/summary.test.tsx'] });
  assert.equal(dep('api:src/payments/charge.ts').of, 'api:src/orders/other.ts');
  assert.deepEqual([dep('api:apps/api/**').level, dep('api:libs/money/**').risk], ['indirect', 'low']);
  assert.ok(!report.dependents.some((d) => d.unit.startsWith('web:src/home.tsx')), 'a same-named call without the client import is not a reference');
  assert.deepEqual(report.flowsAtRisk.map((f) => [f.id, f.risk]), [['FLOW-001', 'high'], ['FLOW-003', 'medium']]);
  assert.match(report.flowsAtRisk[0].why, /touched api:src\/orders\/other.ts/);
  assert.deepEqual(report.repos.map((r) => r.name), ['api', 'client']);
  assert.deepEqual(report.gaps.map((g) => g.target), ['api:src/orders/other.ts', 'client:src/generated/api.ts#createOrder', 'FLOW-003']);
  assert.deepEqual(report.analysis.tools.map((x) => [x.tool, x.repo, x.status]), [['related tests', 'api', 'ran'], ['related tests', 'web', 'ran'], ['nx show projects --affected', 'api', 'ran']]);
  assert.ok(calls.some((c) => c[0] === 'nx' && c.includes('--affected') && c.includes('--base=main') && c.includes('--head=feature')));
  // The analyst may add judgement but not drop what the script found.
  assert.deepEqual(analysisErrors(report, report), []);
  const trimmed = { ...report, touched: report.touched.slice(1), dependents: report.dependents.slice(1), analysis: undefined };
  const errs = analysisErrors(trimmed, report).join('\n');
  assert.match(errs, /touched: .* was found by "impact analyze" and may not be dropped/);
  assert.match(errs, /dependents: .* may not be dropped/);
  assert.match(errs, /keep the "analysis" block/);
  assert.deepEqual(analysisErrors(report, null), []);
});

test('analyzeImpact without tools, from a seed, and with nothing to analyse', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  featureBranch(root);
  const repos = ['api', 'client', 'web'].map((name) => ({ name, dir: path.join(root, name) }));
  const r = analyzeImpact({ repos, base: 'main', head: 'feature', systemMap: SYSTEM_MAP });
  assert.deepEqual(r.analysis.operations.breaking, ['createOrder']);
  assert.equal(r.analysis.tools.find((x) => x.tool === 'related tests' && x.repo === 'api').via, 'static import scan');
  // Seed: before any code, the analyst names where the request lands; seeded operations pull in their spec.
  const seeded = analyzeImpact({ repos, seed: { version: 1, request: 'Add a field to getOrder', touched: [{ unit: 'web:src/checkout/**', why: 'shows the field' }], operations: ['getOrder'], newRepos: ['mobile'] }, systemMap: SYSTEM_MAP, depth: 'bug' });
  assert.deepEqual(seeded.touched.map((x) => x.unit), ['web:src/checkout/**', 'api:openapi/openapi.yaml']);
  assert.equal(seeded.request, 'Add a field to getOrder');
  assert.equal(seeded.depth, 'bug');
  assert.equal(seeded.analysis.seeded, true);
  assert.deepEqual(seeded.repos.find((x) => x.name === 'mobile'), { name: 'mobile', reason: 'a repo the request creates', new: true });
  assert.ok(seeded.dependents.some((d) => d.unit === 'web:src/checkout/summary.tsx#getOrder' && d.risk === 'medium'));
  assert.throws(() => analyzeImpact({ repos, base: 'main', head: 'main', systemMap: SYSTEM_MAP }), /nothing to analyse/);
  const missingRef = analyzeImpact({ repos, base: 'main', head: 'feature', seed: { version: 1, touched: [{ unit: 'web:src/home.tsx', why: 'x' }] }, systemMap: null });
  assert.ok(missingRef.notes.some((n) => n.startsWith('web: main or feature not found')));
});

test('impact helpers: spec diff, unit overlap, related tests', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  const changed = SPEC.replace('getOrder', 'getOrderById');
  assert.deepEqual(specDiff(SPEC, changed, 'o.yaml'), { added: ['getOrderById'], removed: ['getOrder'], modified: [], breaking: ['getOrder'], reasons: { getOrder: ['renamed to getOrderById'] }, isSpec: true });
  assert.deepEqual(specDiff(null, SPEC, 'o.yaml').added.length, 3);
  assert.equal(specDiff('a: 1', 'b: 2', 'x.yaml').isSpec, false);
  assert.ok(unitsOverlap('web:src/**', 'web:src/a.ts#f'));
  assert.ok(!unitsOverlap('web:src/**', 'api:src/a.ts'));
  const web = path.join(root, 'web');
  assert.deepEqual(staticRelatedTests(web, listFiles(web), ['src/checkout/summary.tsx', 'e2e/checkout.spec.ts']), ['e2e/checkout.spec.ts', 'src/checkout/summary.test.tsx']);
  assert.deepEqual(relatedTests(web, listFiles(web), ['README.md']), { method: 'none (no code changed)', tests: [] });
  assert.match(relatedTests(web, listFiles(web), ['src/checkout/summary.tsx']).method, /vitest related would run the tests/);
  const api = path.join(root, 'api');
  fakeBin(path.join(api, 'node_modules', '.bin'), 'jest');
  const failed = relatedTests(api, listFiles(api), ['src/orders/service.ts'], { run: () => ({ code: 1, stderr: 'boom' }) });
  assert.deepEqual([failed.method, failed.tests, failed.tool.status], ['static import scan', ['src/orders/service.test.ts'], 'failed']);
});

/** An OpenAPI 3 spec with a shared Order schema, parameters, a request body and responses. */
const BREAK_SPEC = {
  openapi: '3.0.3', info: { title: 'x', version: '1' },
  components: {
    parameters: { Expand: { name: 'expand', in: 'query', schema: { type: 'string' } } },
    schemas: {
      Money: { type: 'object', properties: { amount: { type: 'number' }, currency: { type: 'string' } } },
      Order: { allOf: [{ type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, { properties: { total: { $ref: '#/components/schemas/Money' }, items: { type: 'array', items: { type: 'object', properties: { sku: { type: 'string' } } } } } }] },
      NewOrder: { type: 'object', properties: { sku: { type: 'string' }, note: { type: 'string' } }, required: ['sku'] },
    },
  },
  paths: {
    '/orders/{id}': {
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      get: { operationId: 'getOrder', parameters: [{ $ref: '#/components/parameters/Expand' }], responses: { 200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } }, 404: { description: 'no' } } },
    },
    '/orders': { post: { operationId: 'createOrder', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/NewOrder' } } } }, responses: { 201: { description: 'created' } } } },
    '/legacy': { get: { operationId: 'legacy', responses: { 200: { description: 'ok' } } } },
  },
};

test('specDiff: breaking changes (removed, renamed, moved, params, request and response fields, types) and compatible ones', () => {
  const diff = (mutate) => {
    const after = structuredClone(BREAK_SPEC);
    mutate(after);
    return specDiff(JSON.stringify(BREAK_SPEC), JSON.stringify(after), 'openapi.json');
  };
  const S = (a) => a.components.schemas;
  // Compatible: a new optional response field, a new optional parameter, a description, deprecation, a new 404 removed.
  const ok = diff((a) => {
    S(a).Money.properties.tax = { type: 'number' };
    a.paths['/orders/{id}'].get.parameters.push({ name: 'fields', in: 'query', schema: { type: 'string' } });
    a.paths['/orders/{id}'].get.description = 'Reads an order';
    a.paths['/orders/{id}'].get.deprecated = true;
    delete a.paths['/orders/{id}'].get.responses[404];
    S(a).NewOrder.properties.extra = { type: 'string' };
  });
  assert.deepEqual([ok.modified, ok.breaking], [['getOrder'], []]);
  // Breaking through a shared component: the operation text is unchanged, the $ref target is not.
  const viaRef = diff((a) => { delete S(a).Money.properties.currency; S(a).Order.allOf[1].properties.items.items.properties.sku.type = 'integer'; });
  assert.deepEqual(viaRef.reasons, { getOrder: ['response 200.total.currency removed', 'response 200.items[].sku: type string -> integer'] });
  assert.deepEqual(viaRef.modified, ['getOrder']);
  // Parameters: removed (a $ref one), newly required, added as required, type changed (path-level).
  const params = diff((a) => {
    const g = a.paths['/orders/{id}'];
    g.get.parameters = [{ name: 'page', in: 'query', required: true, schema: { type: 'integer' } }];
    g.parameters[0].schema.type = 'integer';
    a.paths['/legacy'].get.parameters = [{ name: 'q', in: 'query', schema: { type: 'string' } }];
  });
  assert.deepEqual(params.reasons.getOrder, ['parameter path:id: type string -> integer', 'parameter query:expand removed', 'parameter query:page added as required']);
  assert.equal(params.breaking.includes('legacy'), false);
  const optionalToRequired = diff((a) => { a.components.parameters.Expand.required = true; });
  assert.deepEqual(optionalToRequired.reasons, { getOrder: ['parameter query:expand newly required'] });
  // Request body: newly required body, a newly required field, a removed field; additionalProperties keeps removed fields accepted.
  const body = diff((a) => {
    a.paths['/orders'].post.requestBody.required = true;
    S(a).NewOrder.required = ['sku', 'qty'];
    S(a).NewOrder.properties.qty = { type: 'integer' };
    delete S(a).NewOrder.properties.note;
  });
  assert.deepEqual(body.reasons, { createOrder: ['request body newly required', 'request body.note removed', 'request body.qty newly required'] });
  assert.deepEqual(diff((a) => { delete S(a).NewOrder.properties.note; S(a).NewOrder.additionalProperties = true; }).breaking, []);
  // Responses: a removed success response, a changed top-level type; removed operation; moved operation.
  const res = diff((a) => {
    a.paths['/orders'].post.responses = { 200: { description: 'ok' } };
    S(a).Order = { type: 'array', items: { type: 'string' } };
    a.paths['/old-legacy'] = a.paths['/legacy'];
    delete a.paths['/legacy'];
  });
  assert.deepEqual(res.reasons, { createOrder: ['response 201 removed'], getOrder: ['response 200: type object -> array'], legacy: ['moved from GET /legacy to GET /old-legacy'] });
  const removed = diff((a) => { delete a.paths['/legacy']; });
  assert.deepEqual([removed.removed, removed.reasons], [['legacy'], { legacy: ['operation removed'] }]);
  // Swagger 2 style: body parameters carry the schema; a cyclic $ref does not loop.
  const sw = { swagger: '2.0', info: { title: 'x', version: '1' }, definitions: { Self: { $ref: '#/definitions/Self' }, Node: { type: 'object', properties: { next: { $ref: '#/definitions/Node' }, self: { $ref: '#/definitions/Self' }, v: { type: 'string' } } } },
    paths: { '/n': { post: { operationId: 'postNode', parameters: [{ name: 'body', in: 'body', schema: { $ref: '#/definitions/Node' } }], responses: { 200: { description: 'ok', schema: { $ref: '#/definitions/Node' } } } } } } };
  const sw2 = structuredClone(sw);
  sw2.definitions.Node.properties.v.type = 'integer';
  assert.deepEqual(specDiff(JSON.stringify(sw), JSON.stringify(sw2), 's.json').reasons.postNode, ['parameter body:body.v: type string -> integer', 'response 200.v: type string -> integer']);
});

test('CLI: snapshot, facts, system-index, then a run analyses its impact with the script and checks the analyst kept it', (t) => {
  const root = scriptWorkspace(tmpProject(t));
  featureBranch(root);
  const b2a = (...a) => cli(root, a);
  write(path.join(root, '.brief2app', 'org-config.yaml'), `schemaVersion: 1\n${ENGINES_OFF}projects:\n  shop:\n    repos: [api, client, web]\n    approvers: [${JSON.stringify(identityIn(root))}]\n`);
  const P = path.join(root, '.brief2app', 'projects', 'shop');
  assert.equal(b2a('onboard', 'init', '--project', 'shop').code, 0);
  assert.match(b2a('onboard', 'facts', 'shop').stderr, /no snapshot of api: run "onboard snapshot shop" first/);
  assert.match(b2a('onboard', 'system-index', 'shop').stderr, /run "onboard snapshot shop" and "onboard facts shop" first/);
  assert.match(b2a('onboard', 'snapshot', 'shop', 'nope').stderr, /repo must be one of/);
  assert.equal(b2a('onboard', 'snapshot', 'shop').code, 0);
  const facts = b2a('onboard', 'facts', 'shop');
  assert.equal(facts.code, 0, facts.stderr);
  assert.deepEqual(Object.keys(facts.json.facts), ['api', 'client', 'web']);
  assert.deepEqual([facts.json.facts.api.openapi, facts.json.facts.api.nx], [1, true]);
  assert.match(b2a('onboard', 'facts', 'shop', 'nope').stderr, /repo must be one of/);
  const standalone = b2a('onboard', 'facts', '--dir', 'web');
  assert.deepEqual([standalone.code, standalone.json.repo, standalone.json.packageManager], [0, 'web', 'pnpm']);
  const idx = b2a('onboard', 'system-index', 'shop');
  assert.equal(idx.code, 0, idx.stderr);
  assert.deepEqual([idx.json.counts.contracts, idx.json.counts.clientMethods], [1, 2]);
  assert.equal(idx.json.tools.find((x) => x.tool === 'nx graph').status, 'unavailable'); // no node_modules in the checkout
  assert.equal(b2a('onboard', 'status', 'shop').json.snapshots.api.mode, 'checkout');

  // The reader copies the facts' repo-map part and adds its judgement; the mapper adds flows only.
  for (const r of ['api', 'client', 'web']) {
    const seed = json(path.join(root, '.brief2app', 'onboarding', 'shop', 'facts', `${r}.json`)).repoMap;
    put(path.join(P, `repo-map-${r}.json`), { version: 1, ...seed, defaultBranch: 'main', purpose: `${r} of the shop`, conventions: { repo: { layout: 'src/<feature>' } }, orgConfigGaps: [], testBaseline: { recordedAt: '2026-12-27T00:00:00Z', knownLocalFailures: [] }, flakyTests: [] });
    write(path.join(P, 'rules', r, 'AGENTS.md'), `# ${r}\n`);
    const rec = b2a('onboard', 'record-repo', 'shop', r);
    assert.equal(rec.code, 0, rec.stderr);
  }
  const sm = json(path.join(P, 'system-map.json'));
  sm.flows = [{ id: 'FLOW-001', name: 'Checkout', entryPoints: ['web:src/checkout/summary.tsx'], paths: ['web:src/checkout/**', 'api:src/orders/**'], tests: ['web:e2e/checkout.spec.ts'] }];
  put(path.join(P, 'system-map.json'), sm);
  assert.equal(b2a('onboard', 'check', 'shop', '--step', 'system-map').code, 0);
  put(path.join(P, 'system-map.json'), { ...sm, dependencyIndex: [] });
  assert.match(b2a('onboard', 'check', 'shop', '--step', 'system-map').json.errors.join('\n'), /dependencyIndex differs from system-index.json/);
  put(path.join(P, 'system-map.json'), sm);
  for (const s of ['read-repos', 'system-map', 'decisions', 'agents', 'smoke']) b2a('onboard', 'step', 'shop', s, 'done');
  b2a('onboard', 'step', 'shop', 'compliance', 'skipped');
  for (const r of ['api', 'client', 'web']) b2a('onboard', 'smoke', 'shop', r, '--status', 'passed');
  assert.equal(b2a('onboard', 'agents', 'shop').code, 0);
  const g0 = b2a('onboard', 'gate', 'shop');
  assert.equal(g0.code, 0, JSON.stringify(g0.json));
  assert.equal(b2a('onboard', 'approve', 'shop').code, 0);
  assert.deepEqual(b2a('onboard', 'snapshot', 'shop', '--remove').json.removed, []);
  assert.match(fs.readFileSync(path.join(root, '.claude', 'agents', 'web-developer.md'), 'utf8'), /rules\/web\/AGENTS.md` first/);

  // A request: the script writes the report; the analyst may add, never drop.
  const run = b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop');
  assert.equal(run.code, 0, run.stderr);
  const { runId, runDir } = run.json;
  b2a('request-size', runId, 'small');
  assert.match(b2a('impact', 'analyze', runId).stderr, /needs --base and --head, or a seed/);
  assert.match(b2a('impact', 'analyze', runId, '--base', 'main').stderr, /--base and --head go together/);
  assert.match(b2a('impact', 'analyze', '--base', 'main', '--head', 'feature').stderr, /needs a run id or --profile-dir/);
  assert.match(b2a('impact', 'analyze', runId, '--base', 'main', '--head', 'feature', '--depth', 'huge').stderr, /--depth bug\|small\|large\|refactor/);
  const an = b2a('impact', 'analyze', runId, '--base', 'main', '--head', 'feature');
  assert.equal(an.code, 0, an.stderr);
  assert.deepEqual([an.json.flowsAtRisk, an.json.repos], [['FLOW-001'], ['api', 'client']]); // getOrder is only deprecated (not breaking): web's call site is a dependent, not an edit
  const report = json(path.join(runDir, 'artifacts', 'impact-report.json'));
  assert.equal(report.depth, 'small');
  assert.ok(fs.existsSync(path.join(runDir, 'artifacts', 'impact-analysis.json')));
  report.flowsAtRisk[0].why = 'checkout reads getOrder for the summary';
  put(path.join(runDir, 'artifacts', 'impact-report.json'), report);
  const ok = b2a('impact', 'check', runId);
  assert.equal(ok.code, 0, JSON.stringify(ok.json));
  put(path.join(runDir, 'artifacts', 'impact-report.json'), { ...report, dependents: report.dependents.slice(1) });
  assert.match(b2a('impact', 'check', runId).json.errors.join('\n'), /may not be dropped/);
  // Without a run: the profile folder, output to a file.
  const out = path.join(root, 'impact.json');
  const standaloneImpact = b2a('impact', 'analyze', '--profile-dir', P, '--base', 'main', '--head', 'feature', '--repos', 'api,client,web', '--out', out);
  assert.equal(standaloneImpact.code, 0, standaloneImpact.stderr);
  assert.equal(json(out).analysis.base, 'main');
  const seedFile = path.join(root, 'seed.json');
  put(seedFile, { version: 1, touched: [{ unit: 'web:src/home.tsx', why: 'x' }] });
  assert.equal(b2a('impact', 'analyze', '--profile-dir', P, '--seed', seedFile).json.touched[0].unit, 'web:src/home.tsx');
});
