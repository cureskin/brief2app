// Claude Code and opencode resume each other's onboarding and runs (ADR-038): all project state is in `.brief2app/`, the
// runtime is recorded for the record only, a lock held by the other runtime follows the stale-lock rules, and engines,
// dependencies and the SCF catalogue installed under one runtime are found by the other with no new install.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { tmpProject, cli, write, FIX } from './helpers.mjs';
import { workspaceOf, driveRound, jsonOf, stateOf } from './workspace-helpers.mjs';
import * as st from '../lib/core/run/state.mjs';
import { dataDirs, sharedDataDir } from '../lib/hosts/index.mjs';
import { pluginDataDirs } from '../lib/hosts/claude-code/adapter.mjs';
import { ensureDeps } from '../lib/infra/deps-install.mjs';
import { adopt, ensureEngine, installed, MARKER } from '../lib/infra/engines/install.mjs';
import { PINNED } from '../lib/infra/tools.mjs';
import * as scf from '../lib/core/compliance/scf.mjs';
import { sha256 } from '../lib/util/fsutil.mjs';

const CLAUDE = { B2A_RUNTIME: 'claude' };
const OPENCODE = { B2A_RUNTIME: 'opencode' };

/** A runner that uses `first` for its first `n` calls and `second` after: one onboarding across a change of CLI. */
const switching = (ws, first, second, n) => {
  let calls = 0;
  return (...a) => ws.as(calls++ < n ? first : second)(...a);
};

const roundTrip = (t, [first, second]) => {
  const ws = workspaceOf(t);
  const started = ws.as(first)('onboard', 'init', '--project', 'shop', '--repos', 'api,web');
  assert.equal(started.code, 0, started.stderr);
  // A few steps under the first CLI, then the rest under the other: the same init command resumes.
  const runner = switching(ws, first, second, 6);
  const resumed = ws.as(second)('onboard', 'init', '--project', 'shop');
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.deepEqual([resumed.json.resumed, resumed.json.repos, resumed.json.next], [true, ['api', 'web'], 'read-repos']);
  driveRound(ws, ['api', 'web'], { calls: [{ from: 'web', to: 'api', via: 'http', description: 'GET /orders' }], runner, first: true });
  const state = stateOf(ws.root);
  assert.equal(state.status, 'approved');
  const by = new Set([...Object.values(state.steps).map((s) => s.runtime), ...Object.values(state.repoStatus).map((r) => r.runtime)]);
  assert.deepEqual([...by].sort(), ['claude-code', 'opencode'], 'both CLIs worked on it; the record names them');
  assert.equal(state.steps.repos.runtime, first.B2A_RUNTIME === 'claude' ? 'claude-code' : 'opencode');
  assert.equal(state.steps['gate:G0'].runtime, second.B2A_RUNTIME === 'claude' ? 'claude-code' : 'opencode');
  // Generated agents exist for both CLIs whichever one ran the step.
  assert.ok(fs.existsSync(path.join(ws.root, '.claude', 'agents', 'api-developer.md')));
  assert.ok(fs.existsSync(path.join(ws.root, '.opencode', 'agents', 'api-developer.md')));
  // The approved profile is current for a request under either CLI, and status reads the same under both.
  for (const env of [first, second]) assert.equal(ws.as(env)('onboard', 'stale', 'shop').json.current, true);
  assert.deepEqual(ws.as(first)('onboard', 'status', 'shop').json.repoStatus, ws.as(second)('onboard', 'status', 'shop').json.repoStatus);
  // The org file follows the approval whichever CLI approved.
  assert.match(fs.readFileSync(ws.orgFile, 'utf8'), /repos: \[api, web\]/);
};

test('onboarding started under Claude Code resumes under opencode, and the other way round', (t) => {
  roundTrip(t, [CLAUDE, OPENCODE]);
  roundTrip(t, [OPENCODE, CLAUDE]);
});

test('a run started under one CLI resumes under the other: a live lock is refused with the holder named, a stale one is taken over', (t) => {
  const ws = workspaceOf(t);
  const claude = ws.as(CLAUDE);
  const opencode = ws.as(OPENCODE);
  const started = claude('init-run', '--brief', path.join(FIX, 'brief.md'), '--session', 'claude-s1');
  assert.equal(started.code, 0, started.stderr);
  const { runId } = started.json;
  const lockFile = path.join(ws.root, '.brief2app', 'runs', runId, 'lock');
  assert.equal(jsonOf(lockFile).runtime, 'claude-code');

  // The other CLI's session is a different session: refused while the lock is live, and the message says who holds it and until when.
  const live = opencode('resume', runId, '--session', 'oc-s1');
  assert.equal(live.code, 1);
  assert.match(live.stderr, /locked by session claude-s1 \(claude-code, this is opencode\)/);
  assert.match(live.stderr, /live until \d{4}-\d\d-\d\dT.* without progress/);
  // The holder's own session resumes under either label (the runtime never decides).
  assert.equal(claude('resume', runId, '--session', 'claude-s1').code, 0);

  // After two hours without progress the lock is stale: a plain resume says so, --force-unlock takes it over.
  const stale = (hours) => fs.writeFileSync(lockFile, JSON.stringify({ ...jsonOf(lockFile), ts: Date.now() - hours * 3600 * 1000 }));
  stale(3);
  const hint = opencode('resume', runId, '--session', 'oc-s1');
  assert.equal(hint.code, 1);
  assert.match(hint.stderr, /The lock is stale; re-run with --force-unlock to take it over/);
  const taken = opencode('resume', runId, '--session', 'oc-s1', '--force-unlock');
  assert.equal(taken.code, 0, taken.stderr);
  assert.equal(jsonOf(lockFile).session, 'oc-s1');
  assert.equal(jsonOf(lockFile).runtime, 'opencode');
  assert.equal(taken.json.next, 'discovery');

  // The next step runs under opencode with the new session; the old session can no longer change the run.
  const step = opencode('step', runId, 'discovery', 'running', '--session', 'oc-s1');
  assert.equal(step.code, 0, step.stderr);
  assert.match(claude('step', runId, 'discovery', 'done', '--session', 'claude-s1').stderr, /locked by session oc-s1, not claude-s1/);
  assert.equal(jsonOf(path.join(ws.root, '.brief2app', 'runs', runId, 'run-state.json')).steps.discovery.runtime, 'opencode');

  // And back: Claude Code takes the run over from opencode the same way.
  stale(5);
  const back = claude('resume', runId, '--session', 'claude-s2', '--force-unlock');
  assert.equal(back.code, 0, back.stderr);
  assert.equal(back.json.next, 'discovery', 'the step opencode started is still the next one');
  assert.deepEqual([jsonOf(lockFile).session, jsonOf(lockFile).runtime], ['claude-s2', 'claude-code']);
  const done = claude('step', runId, 'discovery', 'done', '--session', 'claude-s2');
  assert.equal(done.code, 0, done.stderr);
  assert.equal(done.json.next, 'requirements');
  assert.equal(jsonOf(path.join(ws.root, '.brief2app', 'runs', runId, 'run-state.json')).steps.discovery.runtime, 'claude-code');
});

test('acquireLock: same session always, a live lock of another session refused whichever runtime holds it, a stale one only with --force-unlock', (t) => {
  const dir = tmpProject(t);
  const now = Date.now();
  assert.equal(st.acquireLock(dir, { session: 'a', now, runtime: 'claude-code' }), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'lock'), 'utf8')).runtime, 'claude-code');
  assert.equal(st.acquireLock(dir, { session: 'a', now: now + 1000, runtime: 'opencode' }), true, 'the same session under another runtime label');
  assert.throws(() => st.acquireLock(dir, { session: 'b', now: now + 1000, runtime: 'opencode' }), /locked by session a \(opencode\) on .*live until/s);
  assert.throws(() => st.acquireLock(dir, { session: 'b', now: now + 1000, runtime: 'claude-code' }), /locked by session a \(opencode, this is claude-code\) on .*live until/s);
  assert.throws(() => st.acquireLock(dir, { session: 'b', now: now + 1000 }), /locked by session a \(opencode\) on/, 'no runtime given: no "this is"');
  assert.throws(() => st.acquireLock(dir, { session: 'b', now: now + st.LOCK_STALE_MS + 5000, runtime: 'claude-code' }), /stale; re-run with --force-unlock/);
  assert.equal(st.acquireLock(dir, { session: 'b', now: now + st.LOCK_STALE_MS + 5000, forceUnlock: true, runtime: 'claude-code' }), true);
  assert.throws(() => st.acquireLock(dir, { session: 'a', now: now + st.LOCK_STALE_MS + 6000, runtime: 'opencode' }), /locked by session b \(claude-code, this is opencode\)/);
  // A lock written before runtimes were recorded names none.
  fs.writeFileSync(path.join(dir, 'lock'), JSON.stringify({ session: 'old', host: 'h', ts: now }));
  assert.throws(() => st.acquireLock(dir, { session: 'c', now, runtime: 'opencode' }), /locked by session old on h/);
});

// ---- plugin data: engines, indexes, dependencies, the SCF catalogue

/** A machine for the data-dir tests: a home with the folders each CLI uses, nothing pinned by B2A_DATA_DIR. */
function machine(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-xrt-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = {
    HOME: home, XDG_DATA_HOME: path.join(home, 'xdg'), CLAUDE_CONFIG_DIR: path.join(home, 'cc'), B2A_SHARED_DIR: path.join(home, 'shared'),
    B2A_DATA_DIR: '', CLAUDE_PLUGIN_DATA: '', B2A_SCF_DIR: '', B2A_SCF_MANIFEST: '',
  };
  return {
    home, env,
    opencodeData: path.join(home, 'xdg', 'opencode', 'brief2app'),
    claudeData: path.join(home, 'cc', 'plugins', 'data', 'brief2app-brief2app-marketplace'),
  };
}

/** An engine installed at its pinned version under `data` (what the install writes: version dir with marker, bin and an index). */
function installEngine(data, id = 'codegraph') {
  const dir = path.join(data, 'engines', id, PINNED[id]);
  write(path.join(dir, 'bin', id), '#!/bin/sh\necho ok\n');
  write(path.join(dir, MARKER), JSON.stringify({ id, version: PINNED[id], bin: `bin/${id}`, source: 'test', installedAt: '2026-12-31T00:00:00Z' }));
  write(path.join(data, 'engines', id, 'index', 'graph.db'), 'indexed\n');
  return dir;
}

test('dataDirs: the active runtime first, the shared folder, then every runtime\'s own folder; a pinned folder is the only one searched', (t) => {
  const m = machine(t);
  fs.mkdirSync(m.claudeData, { recursive: true });
  fs.mkdirSync(path.join(m.home, 'cc', 'plugins', 'data', 'other-plugin'), { recursive: true });
  fs.mkdirSync(path.join(m.home, 'cc', 'plugins', 'data', 'brief2app-x'), { recursive: true });
  write(path.join(m.home, 'cc', 'plugins', 'data', 'brief2app-file'), 'not a folder');
  const shared = path.join(m.home, 'shared');
  const env = { ...m.env, B2A_DATA_DIR: undefined };
  assert.deepEqual(pluginDataDirs(env), [m.claudeData, path.join(m.home, 'cc', 'plugins', 'data', 'brief2app-x')], 'the Claude Code plugin data folders of brief2app');
  assert.deepEqual(dataDirs({ ...env, B2A_RUNTIME: 'opencode' }), [m.opencodeData, shared, ...pluginDataDirs(env)]);
  assert.deepEqual(dataDirs({ ...env, B2A_RUNTIME: 'claude', CLAUDE_PLUGIN_DATA: '/plugin-data' }), ['/plugin-data', shared, ...pluginDataDirs(env), m.opencodeData]);
  assert.deepEqual(pluginDataDirs({ CLAUDE_CONFIG_DIR: path.join(m.home, 'none') }), []);
  assert.equal(sharedDataDir({ B2A_DATA_DIR: '/d' }), '/d');
  assert.equal(sharedDataDir({ B2A_SHARED_DIR: '/s', B2A_DATA_DIR: '/d' }), '/s');
  assert.equal(sharedDataDir({}), path.join(os.homedir(), '.brief2app'));
  assert.deepEqual(dataDirs({ B2A_RUNTIME: 'neutral', B2A_DATA_DIR: '/pinned', B2A_SHARED_DIR: '/s' }), ['/pinned', '/s']);
  assert.deepEqual(dataDirs({ B2A_RUNTIME: 'opencode', B2A_DATA_DIR: '/pinned', B2A_SHARED_DIR: '/s' }), ['/pinned', '/s'], 'nothing else is searched when a data dir is pinned');
});

test('engines installed under the other CLI are adopted, with their index, and nothing is downloaded', (t) => {
  const m = machine(t);
  const pin = { id: 'codegraph', version: PINNED.codegraph, kind: 'npm' };
  const shared = path.join(m.home, 'shared', 'engines');
  const from = path.join(m.opencodeData, 'engines');
  installEngine(m.opencodeData);
  assert.equal(installed(shared, pin), null);
  assert.equal(adopt(pin, shared, [shared, path.join(m.home, 'nowhere'), from]), from, 'the shared folder itself and empty folders are skipped');
  const have = installed(shared, pin);
  assert.ok(have, 'the pinned copy is in the shared folder now');
  assert.equal(fs.readFileSync(path.join(shared, 'codegraph', 'index', 'graph.db'), 'utf8'), 'indexed\n');
  assert.equal(adopt({ ...pin, version: '9.9.9' }, shared, [from]), null, 'another version is not adopted');
  // ensureEngine uses it with no download, even with downloads off; without any copy it still fails offline.
  const noFetch = async () => { throw new Error('no download expected'); };
  const fresh = path.join(m.home, 'fresh', 'engines');
  return ensureEngine(pin, { enginesDir: fresh, searchDirs: [from], offline: true, fetchImpl: noFetch }).then(async (r) => {
    assert.deepEqual([r.status, r.adoptedFrom], ['present', from]);
    assert.ok(fs.existsSync(path.join(fresh, 'codegraph', 'index', 'graph.db')));
    await assert.rejects(ensureEngine(pin, { enginesDir: path.join(m.home, 'other', 'engines'), searchDirs: [path.join(m.home, 'nowhere')], offline: true }), /not installed, and downloads are off/);
    const again = await ensureEngine(pin, { enginesDir: fresh, searchDirs: [from], offline: true });
    assert.equal(again.adoptedFrom, undefined, 'a second call finds its own copy');
  });
});

test('CLI: engines installed under opencode are used under Claude Code and the other way round, with no reinstall', (t) => {
  const m = machine(t);
  const root = tmpProject(t);
  const run = (env, ...a) => cli(root, ['engines', 'install', '--engine', 'codegraph', ...a], { ...m.env, ...env });
  // None anywhere: downloads are off in the tests, so it fails and says so.
  assert.match(run(CLAUDE).stderr, /not installed, and downloads are off/);
  installEngine(m.opencodeData);
  const underClaude = run(CLAUDE);
  assert.equal(underClaude.code, 0, underClaude.stderr);
  assert.deepEqual([underClaude.json.engines[0].status, underClaude.json.engines[0].adoptedFrom], ['present', path.join(m.opencodeData, 'engines')]);
  assert.equal(underClaude.json.dataDir, path.join(m.home, 'shared', 'engines'));
  assert.equal(run(OPENCODE, '--check').json.ok, true, 'both CLIs now use the one shared folder');
  // The other way: an engine installed by Claude Code (its plugin data folder) is found under opencode.
  const m2 = machine(t);
  installEngine(m2.claudeData);
  const underOpencode = cli(root, ['engines', 'install', '--engine', 'codegraph'], { ...m2.env, ...OPENCODE });
  assert.equal(underOpencode.code, 0, underOpencode.stderr);
  assert.equal(underOpencode.json.engines[0].adoptedFrom, path.join(m2.claudeData, 'engines'));
  assert.ok(fs.existsSync(path.join(m2.home, 'shared', 'engines', 'codegraph', 'index', 'graph.db')));
});

test('ensureDeps: dependencies already installed under the other CLI count as present; otherwise they are installed', (t) => {
  const m = machine(t);
  const root = path.join(m.home, 'plugin');
  write(path.join(root, 'package.json'), '{"name":"x"}');
  write(path.join(root, 'package-lock.json'), '{"lock":1}');
  const other = path.join(m.home, 'other-data');
  write(path.join(other, 'node_modules', 'ajv', 'package.json'), '{}');
  write(path.join(other, '.deps-sha256'), sha256(fs.readFileSync(path.join(root, 'package-lock.json'))));
  const mine = path.join(m.home, 'my-data');
  const calls = [];
  const run = (...a) => calls.push(a);
  assert.equal(ensureDeps({ root, data: mine, also: [other], run }), 'present');
  assert.deepEqual(calls, [], 'no npm ci');
  assert.equal(fs.existsSync(mine), false);
  fs.writeFileSync(path.join(other, '.deps-sha256'), 'a different lock');
  assert.equal(ensureDeps({ root, data: mine, also: [other], run }), 'installed');
  assert.equal(calls.length, 1);
  assert.equal(ensureDeps({ root, data: null, also: [other], run }), 'no-data-dir');
});

test('SCF catalogue downloaded under the other CLI is found without fetching it again', (t) => {
  const m = machine(t);
  const release = '2099.1';
  const file = `scf-full-${release}.json`;
  const body = Buffer.from(JSON.stringify({ metadata: { schema_version: '2.0.0', version: release }, domains: [], controls: [] }));
  const pins = path.join(m.home, 'pins');
  const real = JSON.parse(fs.readFileSync(scf.MANIFEST, 'utf8'));
  write(path.join(pins, 'scf.json'), JSON.stringify({ default: release, releases: { [release]: { file, bytes: body.length, url: 'https://example.invalid/scf.json', sources: real.releases['2026.4'].sources } } }));
  write(path.join(pins, 'vendor', release, 'SHA256SUMS'), `${sha256(body)}  ${file}\n`);
  const env = { ...m.env, B2A_RUNTIME: 'opencode', B2A_SCF_MANIFEST: path.join(pins, 'scf.json'), B2A_DATA_DIR: undefined, B2A_SCF_DIR: undefined };
  assert.deepEqual(scf.searchDirs({ ...env, B2A_SCF_DIR: '/scf' }), ['/scf']);
  assert.equal(scf.searchDirs(env)[0], path.join(m.opencodeData, 'scf'));
  assert.throws(() => scf.load({ release, env }), /is not downloaded/);
  write(path.join(m.claudeData, 'scf', release, file), body);
  assert.ok(scf.load({ release, env }), 'found in the Claude Code folder');
  const noFetch = async () => { throw new Error('no download expected'); };
  return scf.fetchRelease({ release, dir: scf.dataDir(env), fetchImpl: noFetch, env }).then((r) => {
    assert.deepEqual([r.fetched, r.file], [false, path.join(m.claudeData, 'scf', release, file)]);
  });
});
