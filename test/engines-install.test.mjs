// Engine install and update (ADR-030): pins, integrity checks, the plugin data dir layout, no-op when present,
// re-install and prune on a pin change, refusal on a mismatch, clear errors, the off opt-out, the plugin copy before
// PATH, telemetry env on every spawn, and outdated checks. No network and no real engine: fetch, tar, npm and the
// engines' version commands are injected fakes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { tmpProject, write, ROOT } from './helpers.mjs';
import * as inst from '../lib/infra/engines/install.mjs';
import * as engines from '../lib/infra/engines/index.mjs';
import * as cbm from '../lib/infra/engines/codebase-memory.mjs';
import * as cg from '../lib/infra/engines/codegraph.mjs';
import { PINNED, PINNED_INSTALL, ENGINE_ENV } from '../lib/infra/tools.mjs';

const ok = (stdout) => ({ code: 0, stdout, stderr: '', error: null });
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const ARCHIVE = zlib.gzipSync(Buffer.from('fake codebase-memory-mcp release archive'));
const PLATFORM = 'linux-x64';

/** A release pin whose archive is ARCHIVE (served by fakeFetch). */
const cbmPin = (over = {}) => ({ ...PINNED_INSTALL['codebase-memory-mcp'], id: 'codebase-memory-mcp', version: PINNED['codebase-memory-mcp'],
  assets: { [PLATFORM]: { file: 'cbm-linux.tar.gz', sha256: sha(ARCHIVE) } }, ...over });

/** An npm pin whose lockfile lives in `lockDir` (written by writeLock). */
const cgPin = (lockDir, over = {}) => ({ ...PINNED_INSTALL.codegraph, id: 'codegraph', version: PINNED.codegraph, lock: lockDir, ...over });

function writeLock(dir, { version = PINNED.codegraph, platform = PLATFORM, integrity = 'sha512-AAAA', resolved = 'https://registry.npmjs.org/x.tgz' } = {}) {
  const pkg = '@colbymchenry/codegraph';
  write(path.join(dir, 'package.json'), JSON.stringify({ name: 'b2a-engine-codegraph', private: true, dependencies: { [pkg]: version } }));
  write(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
    '': { dependencies: { [pkg]: version } },
    [`node_modules/${pkg}`]: { version, resolved, integrity },
    [`node_modules/${pkg}-${platform}`]: { version, resolved, integrity, optional: true },
  } }));
  return dir;
}

/** fetch that serves ARCHIVE (or `body`) for every https URL; records URLs. */
function fakeFetch({ body = ARCHIVE, status = 200, fail = null } = {}) {
  const urls = [];
  const fn = async (url) => {
    urls.push(url);
    if (fail) throw Object.assign(new TypeError('fetch failed'), { cause: { code: fail } });
    return { ok: status === 200, status, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) };
  };
  return { fn, urls };
}

/**
 * Runner for tar, npm and the engines' version commands. tar writes the binary into the staging dir; npm ci writes
 * node_modules (the main package and the platform bundle). Records every spawn with its env.
 */
function fakeRun({ versions = {}, tarFail = false, npmFail = null, npmVersion = PINNED.codegraph, npmNoBundle = false, versionFail = false } = {}) {
  const calls = [];
  const run = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, opts });
    const name = path.basename(cmd);
    if (name === 'tar') {
      if (tarFail) return { code: 2, stdout: '', stderr: 'tar: bad archive' };
      const to = args[args.indexOf('-C') + 1];
      fs.writeFileSync(path.join(to, args.at(-1)), '#!/bin/sh\n');
      return ok('');
    }
    if (name === 'codesign') return ok('');
    if (name === 'npm' && args[0] === 'ci') {
      if (npmFail === 'integrity') return { code: 1, stdout: '', stderr: 'npm ERR! code EINTEGRITY\nnpm ERR! sha512 integrity checksum failed' };
      if (npmFail) return { code: 1, stdout: '', stderr: `npm ERR! ${npmFail}` };
      const nm = path.join(opts.cwd, 'node_modules', '@colbymchenry');
      write(path.join(nm, 'codegraph', 'package.json'), JSON.stringify({ version: npmVersion }));
      if (!npmNoBundle) write(path.join(nm, `codegraph-${PLATFORM}`, 'bin', 'codegraph'), '#!/bin/sh\n');
      return ok('added 2 packages');
    }
    if (name === 'codebase-memory-mcp' || name === 'codegraph') {
      if (versionFail) return { code: 126, stdout: '', stderr: 'cannot execute binary file' };
      const id = name;
      return ok(`${id} ${versions[id] ?? PINNED[id]}\n`);
    }
    return { code: 127, stdout: '', stderr: `${name}: not found` };
  };
  return { run, calls };
}

test('pins: every engine has an official source and an integrity check; the committed codegraph lockfile matches the pin', () => {
  assert.deepEqual(Object.keys(PINNED_INSTALL).sort(), Object.keys(PINNED).sort());
  const c = PINNED_INSTALL['codebase-memory-mcp'];
  assert.equal(c.tag, `v${PINNED['codebase-memory-mcp']}`);
  assert.equal(c.repo, 'DeusData/codebase-memory-mcp');
  for (const [plat, a] of Object.entries(c.assets)) {
    assert.match(a.sha256, /^[a-f0-9]{64}$/, plat);
    assert.ok(a.file.startsWith('codebase-memory-mcp-') && a.file.endsWith('.tar.gz'), plat);
  }
  assert.ok(c.assets['linux-x64'].file.includes('-portable'), 'Linux uses the static portable build, as upstream install.sh does');
  const lockDir = path.join(ROOT, PINNED_INSTALL.codegraph.lock);
  const lock = JSON.parse(fs.readFileSync(path.join(lockDir, 'package-lock.json'), 'utf8'));
  const pin = { ...PINNED_INSTALL.codegraph, id: 'codegraph', version: PINNED.codegraph };
  for (const plat of pin.platforms) assert.match(inst.checkLock(lock, pin, plat), /^sha512-/);
  assert.ok(Object.entries(lock.packages).filter(([k]) => k).every(([, p]) => p.resolved.startsWith('https://registry.npmjs.org/@colbymchenry/')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(lockDir, 'package.json'), 'utf8')).dependencies['@colbymchenry/codegraph'], PINNED.codegraph);
  assert.equal(ENGINE_ENV.codegraph.CODEGRAPH_TELEMETRY, '0');
  assert.equal(ENGINE_ENV.codegraph.CODEGRAPH_NO_DOWNLOAD, '1');
});

test('enginePins: built-in pins; B2A_ENGINES_PINS replaces sources but never the version', (t) => {
  const dir = tmpProject(t);
  assert.deepEqual(Object.values(inst.enginePins({})).map((p) => [p.id, p.version, p.kind]), [['codebase-memory-mcp', '0.13.0', 'release'], ['codegraph', '1.6.7', 'npm']]);
  const file = write(path.join(dir, 'pins.json'), JSON.stringify({ codegraph: { lock: '/x', version: '9.9.9' } }));
  const p = inst.enginePins({ B2A_ENGINES_PINS: file }).codegraph;
  assert.deepEqual([p.lock, p.version, p.package], ['/x', '1.6.7', '@colbymchenry/codegraph']);
  assert.equal(inst.platformKey('darwin', 'arm64'), 'darwin-arm64');
  assert.equal(inst.engineDataDir(dir), path.join(dir, 'engines'));
  assert.equal(inst.indexDir(path.join(dir, 'engines'), 'codegraph'), path.join(dir, 'engines', 'codegraph', 'index'));
});

test('release install: fresh install into <data>/engines/<id>/<version>, sha256 checked, only the binary extracted, version checked with the engine env; then a no-op', async (t) => {
  const dir = path.join(tmpProject(t), 'engines');
  const f = fakeFetch();
  const r = fakeRun();
  const first = await inst.ensureEngine(cbmPin(), { enginesDir: dir, fetchImpl: f.fn, run: r.run, platform: PLATFORM, now: () => new Date('2026-12-28T00:00:00Z') });
  assert.deepEqual([first.status, first.dir, first.pruned], ['installed', path.join(dir, 'codebase-memory-mcp', '0.13.0'), []]);
  assert.deepEqual(f.urls, ['https://github.com/DeusData/codebase-memory-mcp/releases/download/v0.13.0/cbm-linux.tar.gz']);
  const tar = r.calls.find((c) => c.cmd === 'tar');
  assert.deepEqual(tar.args.slice(0, 2), ['--no-same-owner', '-xf']);
  assert.equal(tar.args.at(-1), 'codebase-memory-mcp', 'only the binary member: the archive install.sh never lands');
  const marker = JSON.parse(fs.readFileSync(path.join(first.dir, inst.MARKER), 'utf8'));
  assert.deepEqual([marker.integrity, marker.bin, marker.platform, marker.installedAt], [`sha256:${sha(ARCHIVE)}`, 'codebase-memory-mcp', PLATFORM, '2026-12-28T00:00:00.000Z']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'codebase-memory-mcp')), ['0.13.0'], 'no staging dir or archive left');
  assert.equal(fs.statSync(first.bin).mode & 0o111, 0o111);
  // Already present: no download, no spawn.
  const again = await inst.ensureEngine(cbmPin(), { enginesDir: dir, fetchImpl: f.fn, run: r.run, platform: PLATFORM });
  assert.deepEqual([again.status, f.urls.length, r.calls.length], ['present', 1, 2]);
  assert.deepEqual(inst.pluginTool(dir, 'codebase-memory-mcp', {}), { cmd: first.bin, args: [], via: 'plugin' });
  assert.equal(inst.checkInstall(dir, cbmPin(), PLATFORM).installed, true);
  // macOS: the binary is ad-hoc signed, as upstream's installer does.
  const mac = fakeRun();
  await inst.installEngine(cbmPin({ assets: { 'darwin-arm64': { file: 'm.tar.gz', sha256: sha(ARCHIVE) } } }), { enginesDir: path.join(dir, 'mac'), fetchImpl: fakeFetch().fn, run: mac.run, platform: 'darwin-arm64' });
  assert.deepEqual(mac.calls.find((c) => c.cmd === 'codesign').args.slice(0, 3), ['--sign', '-', '--force']);
});

test('pin change: the new version is installed and the old version dirs pruned; the index dir and others stay', async (t) => {
  const dir = path.join(tmpProject(t), 'engines');
  write(path.join(dir, 'codebase-memory-mcp', '0.12.0', inst.MARKER), JSON.stringify({ id: 'codebase-memory-mcp', version: '0.12.0', bin: 'codebase-memory-mcp' }));
  write(path.join(dir, 'codebase-memory-mcp', '0.12.0', 'codebase-memory-mcp'), 'old');
  write(path.join(dir, 'codebase-memory-mcp', '0.11.9', 'partial'), 'no marker');
  write(path.join(dir, 'codebase-memory-mcp', 'index', 'b2a-shop-api.db'), 'index');
  write(path.join(dir, 'codebase-memory-mcp', 'notes.txt'), 'kept');
  const stale = path.join(dir, 'codebase-memory-mcp', '.staging-1-old');
  fs.mkdirSync(stale, { recursive: true });
  const past = new Date(Date.now() - 3 * inst.TIMEOUTS.npm);
  fs.utimesSync(stale, past, past);
  fs.mkdirSync(path.join(dir, 'codebase-memory-mcp', '.staging-2-fresh'));
  assert.deepEqual(inst.checkInstall(dir, cbmPin(), PLATFORM).otherVersions, ['0.11.9', '0.12.0']);
  const r = await inst.ensureEngine(cbmPin(), { enginesDir: dir, fetchImpl: fakeFetch().fn, run: fakeRun().run, platform: PLATFORM });
  assert.deepEqual([r.status, r.pruned], ['installed', ['0.11.9', '0.12.0']]);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'codebase-memory-mcp')).sort(), ['.staging-2-fresh', '0.13.0', 'index', 'notes.txt']);
  // A marker of another version in the pinned dir is not the pinned engine.
  write(path.join(dir, 'codegraph', '1.6.7', inst.MARKER), JSON.stringify({ id: 'codegraph', version: '1.6.6', bin: 'x' }));
  write(path.join(dir, 'codegraph', '1.6.7', 'x'), '');
  assert.equal(inst.installed(dir, { id: 'codegraph', version: '1.6.7' }), null);
  assert.equal(inst.pluginTool(dir, 'nope', {}), null);
  assert.deepEqual(inst.prune(path.join(dir, 'none'), { id: 'codegraph', version: '1.6.7' }), []);
});

test('release install refuses: integrity mismatch, no build for the platform, non-https, HTTP errors, offline, tar failure, a wrong or broken binary; nothing is left behind', async (t) => {
  const dir = path.join(tmpProject(t), 'engines');
  const go = (pin, { fetchOpts, runOpts, platform = PLATFORM, ...rest } = {}) => inst.installEngine(pin, { enginesDir: dir, fetchImpl: fakeFetch(fetchOpts).fn, run: fakeRun(runOpts).run, platform, ...rest });
  const notGzip = Buffer.from('not gzip');
  await assert.rejects(go(cbmPin({ assets: { [PLATFORM]: { file: 'x.tgz', sha256: sha(notGzip) } } }), { fetchOpts: { body: notGzip } }), /x.tgz is not a gzip archive/);
  await assert.rejects(go(cbmPin(), { fetchOpts: { body: Buffer.from('tampered') } }), (e) => e.code === 'INTEGRITY' && /integrity mismatch: cbm-linux.tar.gz has sha256 [a-f0-9]{64}, pinned [a-f0-9]{64}; refused, nothing installed/.test(e.message));
  await assert.rejects(go(cbmPin(), { platform: 'win32-x64' }), (e) => e.code === 'PLATFORM' && /no pinned codebase-memory-mcp 0.13.0 build for win32-x64 \(pinned: linux-x64\)/.test(e.message));
  await assert.rejects(go(cbmPin({ assets: { [PLATFORM]: { file: 'x', sha256: 'y', url: 'http://mirror/x' } } })), /refusing a non-https download: http:\/\/mirror\/x/);
  await assert.rejects(go(cbmPin(), { fetchOpts: { status: 404 } }), /could not download https:\/\/github.com\/.*cbm-linux.tar.gz: HTTP 404/);
  await assert.rejects(go(cbmPin(), { fetchOpts: { fail: 'ENOTFOUND' } }), /could not download .*: ENOTFOUND/);
  await assert.rejects(go(cbmPin({ assets: { [PLATFORM]: { file: 'x', sha256: 'y', url: path.join(dir, 'missing.tgz') } } })), /could not read .*missing.tgz: ENOENT/);
  await assert.rejects(go(cbmPin(), { runOpts: { tarFail: true } }), /tar: tar: bad archive/);
  await assert.rejects(go(cbmPin(), { runOpts: { versions: { 'codebase-memory-mcp': '0.12.0' } } }), /the installed binary reports 0.12.0, pinned 0.13.0; refused/);
  await assert.rejects(go(cbmPin(), { runOpts: { versionFail: true } }), /the installed binary does not run: cannot execute binary file/);
  await assert.rejects(go({ ...cbmPin(), kind: 'pip' }), /unknown install kind "pip"/);
  await assert.rejects(inst.ensureEngine(cbmPin(), { enginesDir: dir, offline: true }), (e) => e.code === 'OFFLINE' && /downloads are off \(B2A_ENGINES_OFFLINE=1\)/.test(e.message));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'codebase-memory-mcp')), [], 'no version dir, staging dir or archive after a refusal');
  // A local mirror file (absolute path or file: URL) is checked the same way.
  const local = path.join(dir, '..', 'mirror', 'cbm.tgz');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, ARCHIVE);
  const viaFile = await go(cbmPin({ assets: { [PLATFORM]: { file: 'cbm.tgz', sha256: sha(ARCHIVE), url: `file://${local}` } } }));
  assert.equal(viaFile.source, `file://${local}`);
});

test('npm install: npm ci --ignore-scripts from the committed lockfile, the platform bundle run directly with telemetry off; refusals', async (t) => {
  const root = tmpProject(t);
  const dir = path.join(root, 'engines');
  const lockDir = writeLock(path.join(root, 'lock'));
  const r = fakeRun();
  const got = await inst.ensureEngine(cgPin(lockDir), { enginesDir: dir, run: r.run, platform: PLATFORM });
  assert.deepEqual([got.status, got.bin], ['installed', path.join(dir, 'codegraph', '1.6.7', 'node_modules', '@colbymchenry', `codegraph-${PLATFORM}`, 'bin', 'codegraph')]);
  const npm = r.calls.find((c) => c.cmd === 'npm');
  assert.deepEqual(npm.args, ['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-update-notifier']);
  assert.equal(npm.opts.env.npm_config_ignore_scripts, 'true');
  const ver = r.calls.find((c) => path.basename(c.cmd) === 'codegraph');
  assert.deepEqual([ver.args, ver.opts.env.CODEGRAPH_TELEMETRY, ver.opts.env.DO_NOT_TRACK, ver.opts.env.CODEGRAPH_NO_DOWNLOAD], [['version'], '0', '1', '1']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(got.dir, inst.MARKER), 'utf8')).integrity, 'sha512-AAAA');
  assert.ok(fs.existsSync(path.join(got.dir, 'package-lock.json')));
  // Refusals: npm's integrity check, other npm failures, a missing platform bundle, another installed version.
  const go = (runOpts, pin = cgPin(lockDir)) => inst.installEngine(pin, { enginesDir: path.join(root, 'e2'), run: fakeRun(runOpts).run, platform: PLATFORM });
  await assert.rejects(go({ npmFail: 'integrity' }), (e) => e.code === 'INTEGRITY' && /integrity mismatch: npm ci refused a package that does not match the lockfile/.test(e.message));
  await assert.rejects(go({ npmFail: 'code ENOTFOUND registry.npmjs.org' }), /npm ci: npm ERR! code ENOTFOUND registry.npmjs.org/);
  await assert.rejects(go({ npmNoBundle: true }), /npm did not install @colbymchenry\/codegraph-linux-x64 .*never uses codegraph's own download fallback/);
  await assert.rejects(go({ npmVersion: '1.6.6' }), /npm ci installed @colbymchenry\/codegraph@1.6.6, pinned 1.6.7/);
  await assert.rejects(inst.installEngine(cgPin(lockDir), { enginesDir: path.join(root, 'e3'), run: fakeRun().run, platform: 'win32-x64' }), (e) => e.code === 'PLATFORM');
  assert.deepEqual(fs.existsSync(path.join(root, 'e2', 'codegraph')) ? fs.readdirSync(path.join(root, 'e2', 'codegraph')) : [], []);
});

test('lockfile check: the pinned version, https or file sources with sha512 for every package, a bundle for the platform', (t) => {
  const root = tmpProject(t);
  const pin = cgPin('lock');
  const read = (d) => JSON.parse(fs.readFileSync(path.join(d, 'package-lock.json'), 'utf8'));
  assert.equal(inst.checkLock(read(writeLock(path.join(root, 'a'))), pin, PLATFORM), 'sha512-AAAA');
  assert.throws(() => inst.checkLock(read(writeLock(path.join(root, 'b'), { version: '1.6.6' })), pin, PLATFORM), /does not pin @colbymchenry\/codegraph@1.6.7/);
  assert.throws(() => inst.checkLock(read(writeLock(path.join(root, 'c'), { integrity: 'sha1-x' })), pin, PLATFORM), /has no https source with sha512 integrity/);
  assert.throws(() => inst.checkLock(read(writeLock(path.join(root, 'd'), { resolved: 'http://x' })), pin, PLATFORM), /has no https source/);
  assert.throws(() => inst.checkLock(read(writeLock(path.join(root, 'e'), { platform: 'darwin-arm64' })), pin, PLATFORM), /no pinned codegraph 1.6.7 build for linux-x64/);
  assert.throws(() => inst.checkLock(null, pin, PLATFORM), /does not pin/);
});

test('install race: another process finished first, its copy is kept', async (t) => {
  const dir = path.join(tmpProject(t), 'engines');
  const r = fakeRun();
  const pin = cbmPin();
  // The fake version check (the last step before the move) installs a valid copy, as a parallel process would.
  const racing = (cmd, args, opts) => {
    if (path.basename(cmd) === 'codebase-memory-mcp' && !inst.installed(dir, pin)) {
      write(path.join(dir, pin.id, pin.version, 'codebase-memory-mcp'), 'theirs');
      write(path.join(dir, pin.id, pin.version, inst.MARKER), JSON.stringify({ id: pin.id, version: pin.version, bin: 'codebase-memory-mcp' }));
    }
    return r.run(cmd, args, opts);
  };
  const got = await inst.installEngine(pin, { enginesDir: dir, fetchImpl: fakeFetch().fn, run: racing, platform: PLATFORM });
  assert.equal(fs.readFileSync(got.bin, 'utf8'), 'theirs');
  assert.deepEqual(fs.readdirSync(path.join(dir, pin.id)), ['0.13.0']);
});

test('outdated: newer upstream releases from gh and npm, read-only; unknown when offline; version compare', () => {
  const pins = inst.enginePins({});
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'gh') return ok('v0.14.1\n');
    return ok('1.6.7\n');
  };
  assert.deepEqual(inst.outdated(pins, { run }).map((e) => [e.id, e.pinned, e.latest, e.status]), [['codebase-memory-mcp', '0.13.0', '0.14.1', 'outdated'], ['codegraph', '1.6.7', '1.6.7', 'current']]);
  assert.deepEqual(calls, [['gh', 'api', 'repos/DeusData/codebase-memory-mcp/releases/latest', '--jq', '.tag_name'], ['npm', 'view', '@colbymchenry/codegraph', 'version', '--no-update-notifier']]);
  const offline = inst.outdated(pins, { run: () => ({ code: 1, stdout: '', stderr: 'error connecting to api.github.com', error: null }) });
  assert.deepEqual(offline.map((e) => [e.status, e.latest, e.reason]), [['unknown', null, 'error connecting to api.github.com'], ['unknown', null, 'error connecting to api.github.com']]);
  assert.equal(inst.outdated(pins, { run: () => ok('no version here') })[0].reason, 'no version in the answer');
  assert.deepEqual([['1.2.3', '1.2.3'], ['1.2.4', '1.2.3'], ['1.10.0', '1.9.9'], ['1.0.0-rc.1', '1.0.0'], ['1.0.0', '1.0.0-rc.1'], ['1.0.0-rc.1', '1.0.0-rc.2'], ['1.0.0-b', '1.0.0-a']].map(([a, b]) => inst.compareVersions(a, b)), [0, 1, 1, -1, 1, -1, 1]);
});

test('ensureEngines: off skips with no install, the plugin copy is installed or present, a PATH copy is the fallback, required failures stop with engine, step and fix, others warn', async (t) => {
  const root = tmpProject(t);
  const data = path.join(root, '.data');
  const lockDir = writeLock(path.join(root, 'lock'));
  const pinsFile = write(path.join(root, 'pins.json'), JSON.stringify({ 'codebase-memory-mcp': { assets: { [PLATFORM]: { file: 'cbm-linux.tar.gz', sha256: sha(ARCHIVE) } } }, codegraph: { lock: lockDir } }));
  const env = { B2A_ENGINES_PINS: pinsFile };
  const r = fakeRun();
  const f = fakeFetch();
  const base = { dataDir: data, env, run: r.run, fetchImpl: f.fn, platform: PLATFORM };
  // off: nothing installed, nothing spawned.
  const off = await engines.ensureEngines({ ...base, config: { engines: { systemMap: 'off', impact: 'off' } }, step: 'test' });
  assert.deepEqual([off.engines.map((e) => [e.id, e.status]), r.calls.length, f.urls.length], [[['codebase-memory-mcp', 'off'], ['codegraph', 'off']], 0, 0]);
  // auto: both installed, then present (a no-op).
  const fresh = await engines.ensureEngines({ ...base, step: 'onboard init' });
  assert.deepEqual(fresh.engines.map((e) => [e.id, e.status, e.keys]), [['codebase-memory-mcp', 'installed', ['systemMap']], ['codegraph', 'installed', ['impact']]]);
  const n = r.calls.length;
  const again = await engines.ensureEngines({ ...base, keys: ['impact'], step: 'impact analyze' });
  assert.deepEqual([again.engines.map((e) => e.status), r.calls.length], [['present'], n]);
  // The engines resolve to the plugin copy, never PATH, once it exists.
  const enginesDir = engines.engineDataDir(data);
  const tool = cg.defaultResolve(enginesDir)(undefined);
  assert.deepEqual([tool.via, tool.cmd], ['plugin', fresh.engines[1].bin]);
  assert.equal(cbm.defaultResolve(enginesDir)(undefined).via, 'plugin');
  assert.equal(cg.defaultResolve(path.join(root, 'empty'))(undefined).via ?? 'unavailable', 'unavailable');

  // Install failure, required: the error names the engine, the step, the config key and the fix.
  const bad = { ...base, dataDir: path.join(root, '.bad'), fetchImpl: fakeFetch({ fail: 'ENOTFOUND' }).fn, run: fakeRun({ npmFail: 'code ENOTFOUND' }).run };
  await assert.rejects(engines.ensureEngines({ ...bad, step: 'onboarding shop (onboard init)' }), (e) => {
    assert.ok(e instanceof engines.EngineRequiredError);
    assert.deepEqual(e.failures.map((x) => [x.id, x.keys, x.required]), [['codebase-memory-mcp', ['systemMap'], true], ['codegraph', ['impact'], true]]);
    assert.match(e.message, /^codebase-memory-mcp 0.13.0 is required for onboarding shop \(onboard init\) \(engines.systemMap: auto\) but could not be installed: could not download .*ENOTFOUND\. Fix: make github.com \(release downloads\) reachable and run "brief2app engines install --engine codebase-memory-mcp", or put codebase-memory-mcp 0.13.0 on PATH; or set engines.systemMap: off in the org config to run without it\.$/m);
    assert.match(e.message, /^codegraph 1.6.7 is required .* npm ci: npm ERR! code ENOTFOUND\. Fix: make the npm registry/m);
    return true;
  });
  // Not required for this step: a warning, and the step goes on.
  const soft = await engines.ensureEngines({ ...bad, required: ['impact'], keys: ['systemMap'], step: 'init-run' });
  assert.deepEqual(soft.engines, []);
  assert.match(soft.warnings[0], /codebase-memory-mcp 0.13.0 could not be installed .* it is not needed by init-run, but later steps that use it will stop\. Fix:/);
  // A pinned copy the engine finds itself (PATH) is the fallback, with a warning.
  const pathCopy = { [cg.ID]: (o) => cg.create({ ...o, resolve: () => ({ cmd: '/usr/local/bin/codegraph', args: [], via: 'path' }), run: () => ok('1.6.7') }) };
  const fb = await engines.ensureEngines({ ...bad, keys: ['impact'], step: 'impact analyze', factories: pathCopy });
  assert.deepEqual(fb.engines.map((e) => [e.id, e.status, e.via]), [['codegraph', 'path', 'path']]);
  assert.match(fb.warnings[0], /codegraph 1.6.7: not installed by brief2app \(npm ci: .*\); using the pinned copy found on PATH/);
  const localCopy = { [cg.ID]: (o) => cg.create({ ...o, resolve: () => ({ cmd: '/repo/node_modules/.bin/codegraph', args: [], via: 'local' }), run: () => ok('1.6.7') }) };
  assert.match((await engines.ensureEngines({ ...bad, keys: ['impact'], factories: localCopy })).warnings[0], /found on the repo's node_modules\/.bin/);
  // A wrong-version PATH copy is no fallback.
  const wrongCopy = { [cg.ID]: (o) => cg.create({ ...o, resolve: () => ({ cmd: '/usr/bin/codegraph', args: [], via: 'path' }), run: () => ok('1.5.0') }) };
  await assert.rejects(engines.ensureEngines({ ...bad, keys: ['impact'], factories: wrongCopy }), /codegraph 1.6.7 is required for this step/);
  // Offline (B2A_ENGINES_OFFLINE=1): nothing downloaded.
  await assert.rejects(engines.ensureEngines({ ...bad, env: { ...env, B2A_ENGINES_OFFLINE: '1' }, keys: ['impact'] }), /downloads are off \(B2A_ENGINES_OFFLINE=1\)/);
  // A key that names an engine of another call site.
  await assert.rejects(engines.ensureEngines({ ...base, config: { engines: { systemMap: 'codegraph' } }, keys: ['systemMap'] }), /engines.systemMap: "codegraph" is not an engine for this call site/);
});

test('required plans: a missing engine is unavailable (not skipped); requiredFailures names the call site unless its key is off', (t) => {
  const dir = tmpProject(t);
  const missing = { [cg.ID]: (o) => cg.create({ ...o, resolve: () => ({ unavailable: 'codegraph: not on PATH' }) }), [cbm.ID]: (o) => cbm.create({ ...o, resolve: () => ({ unavailable: 'x' }) }) };
  const req = engines.planEngines({ dataDir: dir, factories: missing, required: true });
  assert.deepEqual(engines.resolveEngine(req, 'impact').entry.status, 'unavailable');
  assert.equal(engines.resolveEngine(engines.planEngines({ dataDir: dir, factories: missing }), 'impact').entry.status, 'skipped');
  req.updates.push({ entry: { id: 'codegraph', version: '1.6.7', status: 'unavailable', reason: 'not installed' }, callSite: 'impact', section: {} });
  req.updates.push({ entry: { id: 'codebase-memory-mcp', version: '0.13.0', status: 'failed' }, callSite: 'systemMap', section: { reason: 'index failed: api: boom' } });
  req.updates.push({ entry: { id: 'codegraph', version: '1.6.7', status: 'ran' }, callSite: 'flows', section: {} });
  const fails = engines.requiredFailures(req);
  assert.deepEqual(fails.map((f) => [f.id, f.callSite, f.key, f.status, f.reason]), [['codegraph', 'impact', 'impact', 'unavailable', 'not installed'], ['codebase-memory-mcp', 'systemMap', 'systemMap', 'failed', 'index failed: api: boom']]);
  const err = engines.requiredError(fails, 'onboard system-index shop');
  assert.match(err.message, /^codegraph 1.6.7 could not run at impact of onboard system-index shop: not installed\. Fix: run "brief2app engines install --engine codegraph" and retry .*or set engines.impact: off/m);
  assert.match(err.message, /^codebase-memory-mcp 0.13.0 failed at systemMap of onboard system-index shop: index failed: api: boom\./m);
  assert.match(engines.requiredError([{ id: 'codegraph', version: '1.6.7', callSite: 'impact', key: 'impact', status: 'failed', reason: null }], 's').message, /no reason given/);
  const offPlan = engines.planEngines({ config: { engines: { impact: 'off' } }, dataDir: dir, required: true });
  offPlan.updates.push({ entry: { id: 'codegraph', version: '1.6.7', status: 'failed' }, callSite: 'impact', section: {} });
  assert.deepEqual(engines.requiredFailures(offPlan), []);
  assert.deepEqual(engines.requiredFailures(engines.planEngines({ dataDir: dir })), []);
  assert.equal(engines.engineIdOf({ engines: { impact: 'codegraph' } }, 'impact'), 'codegraph');
});
