// `brief2app affected` (ADR-028): the affected set of a change from nx, jest and vitest, the static import fallback,
// shared code, CI evidence and the CLI. Tools are injected runners or a fake node script; no real nx, jest or vitest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tmpProject, cli, write, FIX } from './helpers.mjs';
import { mkRepo, commit, git } from './onboard-helpers.mjs';
import { writeJson } from '../lib/util/fsutil.mjs';
import { validate } from '../lib/util/validate.mjs';
import * as af from '../lib/core/impact/affected.mjs';
import { TOOL_ENV } from '../lib/infra/tools.mjs';

const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-affected-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

/** A runner that answers by tool name and records [tool, args, opts]. */
function fakeRunner(answers) {
  const calls = [];
  const run = (cmd, args, opts) => {
    calls.push({ tool: path.basename(cmd), args, opts });
    const a = answers[path.basename(cmd)];
    return typeof a === 'function' ? a(args, opts) : a ?? { code: 1, stdout: '', stderr: 'no answer' };
  };
  return { run, calls };
}

/** Executable placeholders in the repo's node_modules/.bin (the runner is injected, so they never run). */
const bins = (dir, ...names) => { for (const n of names) { write(path.join(dir, 'node_modules', '.bin', n), '#!/bin/sh\nexit 1\n'); fs.chmodSync(path.join(dir, 'node_modules', '.bin', n), 0o755); } };
const IGNORE = { '.gitignore': 'node_modules\n' };

/** A repo on main, then a feature branch with `changes` committed. Returns the repo dir. */
function branchRepo(root, name, files, changes) {
  const dir = mkRepo(root, name, { ...IGNORE, ...files });
  git(dir, 'checkout', '-q', '-b', 'feature');
  commit(dir, changes);
  return dir;
}

test('Nx workspace: affected projects with NX_DAEMON=false, and nx affected as the command', (t) => {
  const root = tmp(t);
  const dir = branchRepo(root, 'mono', {
    'package.json': JSON.stringify({ name: 'mono', devDependencies: { nx: '20.0.0', jest: '29.7.0' } }),
    'nx.json': JSON.stringify({ targetDefaults: { test: {}, lint: {} } }),
    'apps/api/project.json': JSON.stringify({ name: 'api', targets: { test: {}, lint: {} } }),
    'libs/util/project.json': JSON.stringify({ name: 'util', targets: { test: {}, lint: {} } }),
    'libs/util/src/a.ts': 'export const a = 1;\n',
  }, { 'libs/util/src/a.ts': 'export const a = 2;\n' });
  bins(dir, 'nx', 'jest');
  const { run, calls } = fakeRunner({ nx: { code: 0, stdout: 'banner\n["util","api"]\n' }, jest: { code: 0, stdout: `${path.join(dir, 'libs/util/src/a.test.ts')}\n` } });
  const r = af.affected({ repo: dir, base: 'main', head: 'feature', run });
  assert.deepEqual(r.changed, ['libs/util/src/a.ts']);
  assert.deepEqual(r.nx, { status: 'ran', via: 'local', projects: ['api', 'util'] });
  assert.equal(r.all, false);
  const nxCall = calls.find((c) => c.tool === 'nx');
  assert.deepEqual(nxCall.args, ['show', 'projects', '--affected', '--base=main', '--head=feature', '--json']);
  for (const c of calls) {
    assert.equal(c.opts.env.NX_DAEMON, 'false', `${c.tool} runs with the Nx daemon off`);
    assert.equal(c.opts.cwd, dir);
  }
  assert.deepEqual(r.tests, { runner: 'jest', status: 'ran', via: 'local', files: ['libs/util/src/a.test.ts'] });
  assert.equal(r.commands.length, 1, 'nx runs lint and test: no separate jest or eslint command');
  const [cmd] = r.commands;
  assert.equal(path.basename(cmd.cmd), 'nx');
  assert.deepEqual(cmd.args, ['affected', '-t', 'lint,test', '--base=main', '--head=feature', '--outputStyle=static']);
  assert.deepEqual(cmd.env, { NX_DAEMON: 'false', NX_NO_CLOUD: 'true', NX_TUI: 'false', CI: 'true' });
  assert.match(r.reason, /2 affected Nx project\(s\)/);

  // nx finds no affected project: jest still runs the related tests it lists.
  const empty = af.affected({ repo: dir, base: 'main', head: 'feature', run: fakeRunner({ nx: { code: 0, stdout: '[]' }, jest: { code: 0, stdout: '' } }).run });
  assert.deepEqual(empty.nx.projects, []);
  assert.deepEqual(empty.commands.map((c) => path.basename(c.cmd)), ['jest']);

  // nx fails: the failure is recorded, nothing is installed, the tests still come from jest.
  const failing = fakeRunner({ nx: { code: 1, stderr: 'Cannot find project graph' }, jest: { code: 0, stdout: '' } });
  const f = af.affected({ repo: dir, base: 'main', head: 'feature', run: failing.run });
  assert.equal(f.nx.status, 'failed');
  assert.match(f.nx.reason, /project graph/);
  assert.ok(f.commands.some((c) => path.basename(c.cmd) === 'jest' && c.args.includes('--findRelatedTests')), 'jest runs the related tests when nx did not');
});

test('a real spawn: the default runner passes TOOL_ENV (no daemon) and returns after the process exits', (t) => {
  const root = tmp(t);
  const dir = branchRepo(root, 'mono', {
    'nx.json': JSON.stringify({ targetDefaults: { test: {} } }),
    'apps/api/project.json': JSON.stringify({ name: 'api', targets: { test: {} } }),
    'apps/api/src/main.ts': 'export {};\n',
  }, { 'apps/api/src/main.ts': 'export const x = 1;\n' });
  const nx = write(path.join(dir, 'node_modules', '.bin', 'nx'), '#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify([`daemon-${process.env.NX_DAEMON}`, `tui-${process.env.NX_TUI}`]));\n');
  fs.chmodSync(nx, 0o755);
  const r = af.affected({ repo: dir, base: 'main', head: 'feature' });
  assert.deepEqual(r.nx.projects, ['daemon-false', 'tui-false']);
  assert.equal(TOOL_ENV.NX_DAEMON, 'false');
});

test('Jest repo: related tests from jest --listTests --findRelatedTests; jest and eslint commands', (t) => {
  const root = tmp(t);
  const dir = branchRepo(root, 'api', {
    'package.json': JSON.stringify({ name: 'api', devDependencies: { jest: '29.7.0', eslint: '9.0.0' } }),
    'jest.config.js': 'module.exports = {};\n',
    'src/a.ts': 'export const a = 1;\n',
    'src/a.test.ts': "import { a } from './a';\n",
  }, { 'src/a.ts': 'export const a = 2;\n', 'README.md': 'docs\n' });
  bins(dir, 'jest', 'eslint');
  const { run, calls } = fakeRunner({ jest: { code: 0, stdout: `${path.join(dir, 'src/a.test.ts')}\n` } });
  const r = af.affected({ repo: dir, base: 'main', head: 'feature', run });
  assert.deepEqual(r.changed, ['README.md', 'src/a.ts']);
  assert.equal(r.nx.status, 'none');
  assert.deepEqual(r.tests, { runner: 'jest', status: 'ran', via: 'local', files: ['src/a.test.ts'] });
  assert.deepEqual(calls[0].args, ['--listTests', '--findRelatedTests', path.join(dir, 'src/a.ts')]);
  assert.deepEqual(r.commands.map((c) => [path.basename(c.cmd), ...c.args]), [
    ['jest', '--ci', '--passWithNoTests', '--findRelatedTests', 'src/a.ts'],
    ['eslint', 'src/a.ts'],
  ]);
  assert.ok(r.commands.every((c) => c.cwd === dir && !c.args.some((a) => /retr(y|ies)/i.test(a))), 'run in the repo; no retry flags');

  // jest fails: the static import scan (#96) still finds the test.
  const broken = af.affected({ repo: dir, base: 'main', head: 'feature', run: fakeRunner({ jest: { code: 1, stderr: 'config error' } }).run });
  assert.equal(broken.tests.status, 'failed');
  assert.match(broken.tests.reason, /config error; used the static import scan/);
  assert.deepEqual(broken.tests.files, ['src/a.test.ts']);
});

test('Jest named but not installed: unavailable with a reason, static fallback, nothing installed', (t) => {
  const root = tmp(t);
  const dir = branchRepo(root, 'api', {
    'package.json': JSON.stringify({ name: 'api', devDependencies: { jest: '29.7.0' } }),
    'src/a.js': 'module.exports = 1;\n',
    'test/a.test.js': "require('../src/a');\n",
  }, { 'src/a.js': 'module.exports = 2;\n' });
  const { run, calls } = fakeRunner({});
  const r = af.affected({ repo: dir, base: 'main', head: 'feature', run });
  assert.equal(calls.length, 0, 'no tool ran');
  assert.equal(r.tests.status, 'unavailable');
  assert.match(r.tests.reason, /jest: not in api\/node_modules\/\.bin/);
  assert.deepEqual(r.tests.files, ['test/a.test.js']);
  assert.deepEqual(r.commands, []);
  assert.match(r.notes.join(' '), /installs nothing/);
});

test('Vitest repo: related tests from vitest list --related (no test runs); vitest related --run as the command', (t) => {
  const root = tmp(t);
  const dir = branchRepo(root, 'web', {
    'package.json': JSON.stringify({ name: 'web', devDependencies: { vitest: '4.1.12' } }),
    'vitest.config.ts': 'export default {};\n',
    'src/b.tsx': 'export const B = () => null;\n',
    'src/b.test.tsx': "import { B } from './b';\n",
  }, { 'src/b.tsx': 'export const B = () => 1;\n' });
  bins(dir, 'vitest');
  const { run, calls } = fakeRunner({ vitest: { code: 0, stdout: JSON.stringify([{ file: path.join(dir, 'src/b.test.tsx'), projectName: 'web' }]) } });
  const r = af.affected({ repo: dir, base: 'main', head: 'feature', run });
  assert.deepEqual(calls[0].args, ['list', '--filesOnly', '--json', `--related=${path.join(dir, 'src/b.tsx')}`]);
  assert.equal(calls[0].opts.env.NX_DAEMON, 'false');
  assert.deepEqual(r.tests, { runner: 'vitest', status: 'ran', via: 'local', files: ['src/b.test.tsx'] });
  assert.deepEqual(r.commands.map((c) => [path.basename(c.cmd), ...c.args]), [['vitest', 'related', '--run', 'src/b.tsx']]);
  assert.match(r.reason, /1 related test file\(s\) \(vitest selection\)/);
});

test('No test runner: the static import fallback from #96', (t) => {
  const root = tmp(t);
  const dir = branchRepo(root, 'lib', {
    'package.json': JSON.stringify({ name: 'lib', scripts: { test: 'node --test' } }),
    'src/c.mjs': 'export const c = 1;\n',
    'test/c.test.mjs': "import { c } from '../src/c.mjs';\n",
    'test/other.test.mjs': "import x from '../src/other.mjs';\n",
  }, { 'src/c.mjs': 'export const c = 2;\n' });
  const r = af.affected({ repo: dir, base: 'main', head: 'feature', run: fakeRunner({}).run });
  assert.deepEqual(r.tests, { runner: 'none', status: 'static', reason: 'no jest or vitest in the repo: static import scan', files: ['test/c.test.mjs'] });
  assert.deepEqual(r.commands, []);
  assert.match(r.notes[0], /1 statically related test file/);
});

test('Shared config changed: all is true, the whole suite runs, nx and the selection are skipped', (t) => {
  const root = tmp(t);
  const files = {
    'package.json': JSON.stringify({ name: 'api', devDependencies: { jest: '29.7.0' } }),
    'package-lock.json': '{}\n',
    'src/a.ts': 'export const a = 1;\n',
    'src/db/conn.ts': 'export const db = 1;\n',
  };
  const dir = branchRepo(root, 'api', files, { 'package-lock.json': '{"lockfileVersion":3}\n', 'src/a.ts': 'export const a = 2;\n' });
  bins(dir, 'jest');
  const { run, calls } = fakeRunner({});
  const r = af.affected({ repo: dir, base: 'main', head: 'feature', run });
  assert.equal(r.all, true);
  assert.deepEqual(r.shared.matched, ['package-lock.json']);
  assert.equal(r.shared.source, 'defaults');
  assert.equal(r.tests.status, 'skipped');
  assert.equal(calls.length, 0, 'no selection runs when the whole suite runs');
  assert.deepEqual(r.commands.map((c) => [path.basename(c.cmd), ...c.args]), [['jest', '--ci']]);
  assert.match(r.reason, /shared code changed \(package-lock\.json; globs from defaults\)/);

  // The repo map's sharedCode replaces the defaults.
  const map = { defaultBranch: 'main', sharedCode: ['src/db/**'] };
  assert.equal(af.affected({ repo: dir, base: 'main', head: 'feature', run, repoMap: map }).all, false, 'a lockfile is not shared code for this repo');
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'checkout', '-q', '-b', 'db');
  commit(dir, { 'src/db/conn.ts': 'export const db = 2;\n' });
  const db = af.affected({ repo: dir, base: 'main', head: 'db', run, repoMap: map });
  assert.deepEqual([db.all, db.shared.source, db.shared.matched], [true, 'repo map', ['src/db/conn.ts']]);
});

test('Shared code in Nx: sharedGlobals count, and nx run-many runs every project', (t) => {
  const root = tmp(t);
  const dir = branchRepo(root, 'mono', {
    'nx.json': JSON.stringify({ namedInputs: { sharedGlobals: ['{workspaceRoot}/tools/test-setup.ts', '!{workspaceRoot}/x', { runtime: 'node -v' }] }, targetDefaults: { test: {} } }),
    'apps/api/project.json': JSON.stringify({ name: 'api', targets: { test: {}, typecheck: {} } }),
    'tools/test-setup.ts': 'export {};\n',
  }, { 'tools/test-setup.ts': 'export const s = 1;\n' });
  bins(dir, 'nx');
  const { run, calls } = fakeRunner({});
  const r = af.affected({ repo: dir, base: 'main', head: 'feature', run });
  assert.equal(r.shared.source, 'defaults + nx.json sharedGlobals');
  assert.ok(r.shared.globs.includes('tools/test-setup.ts'));
  assert.equal(r.all, true);
  assert.equal(r.nx.status, 'skipped');
  assert.equal(calls.length, 0);
  assert.deepEqual(r.commands.map((c) => [path.basename(c.cmd), ...c.args]), [['nx', 'run-many', '-t', 'typecheck,test', '--outputStyle=static']]);
  assert.equal(r.commands[0].env.NX_DAEMON, 'false');
});

test('Shared code without jest or vitest: the repo\'s own test script', (t) => {
  const root = tmp(t);
  const dir = branchRepo(root, 'lib', { 'package.json': JSON.stringify({ name: 'lib', scripts: { test: 'node --test' } }), 'pnpm-lock.yaml': 'a\n' }, { 'pnpm-lock.yaml': 'b\n' });
  const r = af.affected({ repo: dir, base: 'main', head: 'feature', run: fakeRunner({}).run });
  assert.equal(r.all, true);
  assert.deepEqual(r.commands.map((c) => [c.cmd, ...c.args]), [['pnpm', 'test']]);
});

test('working tree: without --head, uncommitted and untracked files count; the default base is the default branch', (t) => {
  const root = tmp(t);
  const dir = mkRepo(root, 'lib', { ...IGNORE, 'src/a.mjs': 'export const a = 1;\n', 'src/b.mjs': 'export const b = 1;\n' });
  git(dir, 'checkout', '-q', '-b', 'work');
  commit(dir, { 'src/a.mjs': 'export const a = 2;\n' });
  write(path.join(dir, 'src/b.mjs'), 'export const b = 2;\n');
  write(path.join(dir, 'src/new.mjs'), 'export const n = 1;\n');
  const r = af.affected({ repo: dir, run: fakeRunner({}).run });
  assert.equal(r.base, 'main', 'no origin/main: the local default branch');
  assert.equal(r.head, null);
  assert.deepEqual(r.changed, ['src/a.mjs', 'src/b.mjs', 'src/new.mjs']);
  assert.equal(af.defaultBase(dir, { repoMap: { defaultBranch: 'develop' } }), 'develop');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'main');
  assert.equal(af.defaultBase(dir, {}), 'origin/main');
  assert.throws(() => af.affected({ repo: dir, base: 'nope', head: 'work' }), /ref nope not found/);
  assert.throws(() => af.affected({ repo: path.join(root, 'missing') }), /not found/);
  const none = af.affected({ repo: dir, base: 'work', head: 'work', run: fakeRunner({}).run });
  assert.deepEqual([none.changed, none.all, none.commands], [[], false, []]);
  assert.match(none.reason, /nothing changed between work and work/);
});

test('detectRunner: configs and dependencies; with both, the root config wins, then jest', (t) => {
  const root = tmp(t);
  const dir = path.join(root, 'r');
  write(path.join(dir, 'vitest.config.ts'), 'export default {};\n');
  write(path.join(dir, 'packages/old/jest.config.js'), 'module.exports = {};\n');
  write(path.join(dir, 'vite.config.ts'), 'export default { test: {} };\n');
  assert.equal(af.detectRunner(dir, ['vitest.config.ts', 'packages/old/jest.config.js']), 'vitest');
  assert.equal(af.detectRunner(dir, ['vite.config.ts']), 'vitest');
  write(path.join(dir, 'jest.config.js'), 'module.exports = {};\n');
  assert.equal(af.detectRunner(dir, ['vitest.config.ts', 'jest.config.js']), 'jest');
  write(path.join(dir, 'package.json'), JSON.stringify({ jest: {} }));
  assert.equal(af.detectRunner(dir, ['package.json']), 'jest');
  write(path.join(dir, 'package.json'), '{ not json');
  assert.equal(af.detectRunner(dir, ['package.json']), 'none');
});

test('ciEvidence: the head sha and check runs of a PR from the watcher snapshot', () => {
  const state = { prs: { 'acme/api#7': { snapshot: { head: 'abc1234def', complete: true, checks: [{ name: 'ci / test', workflow: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', runId: 42 }, { name: 'coverage', status: 'IN_PROGRESS', conclusion: null }] } } } };
  assert.deepEqual(af.ciEvidence(state, 'acme/api#7'), {
    pr: 'acme/api#7', headSha: 'abc1234def', complete: true,
    checks: [
      { name: 'ci / test', workflow: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS', runId: 42, headSha: 'abc1234def' },
      { name: 'coverage', workflow: null, status: 'IN_PROGRESS', conclusion: null, runId: null, headSha: 'abc1234def' },
    ],
  });
  assert.equal(af.ciEvidence(state, 'acme/api#8'), null);
  assert.equal(af.ciEvidence(null, 'acme/api#7'), null);
});

test('CLI affected: JSON out, --out file, --pr CI evidence; usage errors', (t) => {
  const root = tmpProject(t);
  const r = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(r.code, 0, r.stderr);
  const { runId, runDir } = r.json;
  branchRepo(root, 'lib', { 'src/c.mjs': 'export const c = 1;\n', 'test/c.test.mjs': "import '../src/c.mjs';\n" }, { 'src/c.mjs': 'export const c = 2;\n' });
  writeJson(path.join(runDir, 'artifacts', 'pr-watch-state.json'), { prs: { 'acme/lib#3': { snapshot: { head: 'feedbeef', checks: [{ name: 'test', conclusion: 'SUCCESS', status: 'COMPLETED' }] } } } });
  const a = cli(root, ['affected', runId, '--repo', 'lib', '--base', 'main', '--head', 'feature', '--pr', 'acme/lib#3', '--out', 'aff.json']);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(a.json.repoName, 'lib');
  assert.deepEqual(a.json.tests.files, ['test/c.test.mjs']);
  assert.equal(a.json.ci.headSha, 'feedbeef');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'aff.json'), 'utf8')), a.json);
  const noSnap = cli(root, ['affected', runId, '--repo', 'lib', '--base', 'main', '--head', 'feature', '--pr', 'acme/lib#4']);
  assert.match(noSnap.json.ci.reason, /no watcher snapshot/);
  assert.equal(cli(root, ['affected', runId]).code, 64);
  assert.equal(cli(root, ['affected', runId, '--repo', 'lib', '--pr', 'bad']).code, 64);
  assert.equal(cli(root, ['affected', runId, '--repo', 'lib', '--base', 'nope']).code, 1);
});

test('qa-report schema: per-check selection and selector; a CI check needs its check run on the head', () => {
  const ci = { name: 'ci / test', conclusion: 'SUCCESS', headSha: 'abc1234', pr: 'acme/api#7' };
  const ok = {
    phase: 'P1', passed: true, coverage: 91.2, coverageSource: { selection: 'ci', ci: { name: 'coverage', conclusion: 'SUCCESS', headSha: 'abc1234' }, report: 'coverage-summary artifact', min: 85 },
    checks: [
      { name: 'related tests', command: 'jest --ci --findRelatedTests src/a.ts', passed: true, selection: 'affected', selector: 'jest --findRelatedTests' },
      { name: 'full unit suite', passed: true, selection: 'ci', selector: 'ci / test', ci },
      { name: 'legacy', command: 'npm test', passed: true },
    ],
    exitCriteria: [{ criterion: 'AC-1', met: true, evidence: 'ci / test SUCCESS on abc1234', check: 'full unit suite', ci }],
  };
  assert.ok(validate('qa-report.schema.json', ok).valid, validate('qa-report.schema.json', ok).errors?.join('; '));
  const bad = (mut) => { const x = structuredClone(ok); mut(x); return validate('qa-report.schema.json', x).valid; };
  assert.equal(bad((x) => { delete x.checks[1].ci; }), false, 'selection ci needs the check run');
  assert.equal(bad((x) => { delete x.checks[0].command; }), false, 'a local check needs its command');
  assert.equal(bad((x) => { x.checks[0].selection = 'nightly'; }), false);
  assert.equal(bad((x) => { delete x.coverageSource.ci; }), false, 'CI coverage names its check run');
  assert.equal(bad((x) => { x.checks[1].ci.headSha = 'main'; }), false, 'a head sha, not a branch');
});
