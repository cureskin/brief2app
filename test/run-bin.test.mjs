import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runBinScript, writeRunBin, runBinPath } from '../lib/core/run/run-bin.mjs';
import { tmpProject, cli, write, FIX, ROOT } from './helpers.mjs';

const tmpDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "b2a-bin-it's "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

/** Run the wrapper from `cwd` with a bare environment: no brief2app on PATH, no plugin or project env variables. */
const bare = (bin, args, cwd) => spawnSync(bin, args, { cwd, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: os.homedir() } });

test('runBinScript holds absolute paths only, quotes them, and sets no env beyond the deps and project dirs', () => {
  const text = runBinScript({ runDir: '/p/.brief2app/runs/r1', projectRoot: '/p', nodePath: '/opt/node/bin/node', cliPath: "/plug/it's/bin/brief2app.mjs", depsDir: '/data/b2a' });
  assert.match(text, /^#!\/bin\/sh\n/);
  assert.match(text, /\nB2A_DEPS_DIR='\/data\/b2a'\nexport B2A_DEPS_DIR\nB2A_PROJECT_DIR='\/p'\nexport B2A_PROJECT_DIR\n/);
  assert.match(text, /\nexec '\/opt\/node\/bin\/node' '\/plug\/it'\\''s\/bin\/brief2app.mjs' "\$@"\n$/);
  assert.match(text, /'\/p\/.brief2app\/runs\/r1\/scripts\/'\*\) ;;/);
  assert.deepEqual(text.match(/^[A-Z0-9_]+=/gm), ['B2A_DEPS_DIR=', 'B2A_PROJECT_DIR=']);
  assert.doesNotMatch(runBinScript({ runDir: '/r', projectRoot: '/', nodePath: '/n', cliPath: '/c' }), /B2A_DEPS_DIR/, 'no deps dir when unknown');
  assert.throws(() => runBinScript({ runDir: 'rel', projectRoot: '/', nodePath: '/n', cliPath: '/c' }), /runDir must be an absolute path/);
  assert.throws(() => runBinScript({ runDir: '/r', projectRoot: '/', nodePath: '/n', cliPath: '/c', depsDir: '/d\nrm -rf /' }), /control character/);
});

test('writeRunBin writes an executable wrapper that runs the CLI and run scripts from any directory', (t) => {
  const dir = tmpDir(t);
  const runDir = path.join(dir, '.brief2app', 'runs', 'r1');
  write(path.join(runDir, 'scripts', 'hello.mjs'), "console.log(JSON.stringify({ args: process.argv.slice(2), deps: process.env.B2A_DEPS_DIR, root: process.env.B2A_PROJECT_DIR }));\n");
  write(path.join(runDir, 'scripts', 'hello.sh'), 'echo "sh $1"\n');
  write(path.join(dir, 'outside.mjs'), 'console.log("outside")\n');
  const bin = writeRunBin(runDir, { depsDir: path.join(dir, 'data') });
  assert.equal(bin, runBinPath(runDir));
  assert.equal(fs.statSync(bin).mode & 0o777, 0o755);
  const elsewhere = tmpDir(t);
  const version = bare(bin, ['version'], elsewhere);
  assert.equal(version.status, 0, version.stderr);
  assert.equal(JSON.parse(version.stdout).version, JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version);
  for (const ref of ['hello.mjs', path.join(runDir, 'scripts', 'hello.mjs')]) {
    const r = bare(bin, ['script', ref, 'a b', '--x'], elsewhere);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { args: ['a b', '--x'], deps: path.join(dir, 'data'), root: dir });
  }
  assert.equal(bare(bin, ['script', 'hello.sh', 'ok'], elsewhere).stdout, 'sh ok\n');
  for (const [ref, msg] of [[path.join(dir, 'outside.mjs'), /only scripts under/], ['../../../outside.mjs', /no \.\./], [`${runDir}/scripts/../../../outside.mjs`, /no \.\./], ['', /usage/], ['-e', /usage/]]) {
    const r = bare(bin, ['script', ref], elsewhere);
    assert.equal(r.status, 64, ref);
    assert.match(r.stderr, msg, ref);
  }
  assert.equal(bare(bin, ['script'], elsewhere).status, 64);
});

test('init-run writes R/bin/b2a and agents-health runs through it without the plugin on PATH; resume rewrites it', (t) => {
  const root = tmpProject(t);
  const run = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(run.code, 0, run.stderr);
  const { runId, runDir, bin } = run.json;
  assert.equal(bin, path.join(runDir, 'bin', 'b2a'));
  assert.doesNotMatch(fs.readFileSync(bin, 'utf8'), /TOKEN|SECRET|GH_|CLAUDE_/);
  const health = bare(bin, ['agents-health', runId], tmpDir(t));
  assert.equal(health.status, 0, health.stderr);
  assert.deepEqual(JSON.parse(health.stdout).flagged, []);
  fs.writeFileSync(bin, '#!/bin/sh\nexit 3\n');
  const resumed = cli(root, ['resume', runId]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(resumed.json.bin, bin);
  assert.equal(bare(bin, ['next', runId], root).status, 0);
});
