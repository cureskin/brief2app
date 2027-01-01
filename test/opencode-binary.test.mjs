// The real opencode binary reads what the install wrote: every exported agent is listed with its permissions, the
// plugin pointer loads, and nothing is skipped or fails to load. Skipped when the binary is absent (B2A_OPENCODE_BIN,
// PATH, or ~/.opencode/bin/opencode). It runs `debug agents --standalone`: no model, no provider, no credential; HOME
// and the XDG folders are empty temp folders, so no user config or auth file of the machine is read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpProject, cli, ROOT } from './helpers.mjs';
import { sha256 } from '../lib/util/fsutil.mjs';

function findBinary() {
  const candidates = [process.env.B2A_OPENCODE_BIN, ...(process.env.PATH ?? '').split(path.delimiter).map((d) => path.join(d, 'opencode')), path.join(os.homedir(), '.opencode', 'bin', 'opencode')];
  return candidates.find((c) => c && fs.existsSync(c) && fs.statSync(c).isFile());
}
const BIN = findBinary();

test('opencode debug agents lists every installed agent in subagent mode with its permissions, loads the plugin and warns about nothing', { skip: BIN ? false : 'no opencode binary (set B2A_OPENCODE_BIN)' }, (t) => {
  const dir = tmpProject(t);
  const home = path.join(dir, 'home');
  const project = path.join(dir, 'app');
  fs.mkdirSync(project, { recursive: true });
  const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'), XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache'), B2A_DATA_DIR: path.join(dir, 'data'), B2A_RUNTIME: 'opencode' };
  const install = cli(dir, ['opencode', 'install', '--project', project], env);
  assert.equal(install.code, 0, install.stderr);

  const r = spawnSync(BIN, ['debug', 'agents', '--standalone', '--print-logs'], {
    cwd: project, encoding: 'utf8', timeout: 90_000, maxBuffer: 64 * 1024 * 1024,
    env: { PATH: process.env.PATH, ...env, NO_COLOR: '1' },
  });
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout.slice(0, 500)}`);
  const logs = `${r.stdout}\n${r.stderr}`;
  assert.doesNotMatch(logs, /agent file skipped|failed to load plugin|ignored unsupported agent fields|level=(WARN|ERROR)/i);
  assert.match(logs, new RegExp(`loading plugin.*${path.join(project, '.opencode', 'plugins', 'brief2app.js').replaceAll('\\', '\\\\')}`));

  const agents = JSON.parse(r.stdout.slice(r.stdout.indexOf('[\n')));
  const byId = Object.fromEntries(agents.map((a) => [a.id, a]));
  const roles = fs.readdirSync(path.join(ROOT, 'agents'), { recursive: true }).filter((f) => f.endsWith('.md')).map((f) => path.basename(f, '.md'));
  assert.equal(roles.length, 27);
  for (const role of roles) {
    assert.ok(byId[role], `${role} is listed`);
    assert.equal(byId[role].mode, 'subagent', role);
    assert.ok(byId[role].description && byId[role].system, role);
  }
  const reviewer = byId['code-reviewer'].permissions;
  assert.deepEqual(reviewer.findLast((p) => p.action === '*'), { action: '*', resource: '*', effect: 'deny' }, 'a tools allowlist became deny-by-default');
  assert.ok(reviewer.some((p) => p.action === 'read' && p.effect === 'allow'));
  const after = reviewer.slice(reviewer.findLastIndex((p) => p.action === '*'));
  assert.deepEqual(after.filter((p) => p.action === 'shell').map((p) => p.resource), ['git diff *', 'git log *'], 'Bash(git diff *) and Bash(git log *) became shell patterns, not a bare shell allow');
  assert.ok(!after.some((p) => p.action === 'webfetch' || p.action === 'subagent'), 'tools the profile does not list stay denied')
  assert.ok(Object.keys(byId).length >= roles.length);

  const config = spawnSync(BIN, ['service', 'stop'], { cwd: project, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH, ...env } });
  assert.ok(config.status === 0 || config.status === 1, config.stderr);
});

function listAgents(project, env) {
  const r = spawnSync(BIN, ['debug', 'agents', '--standalone', '--print-logs'], {
    cwd: project, encoding: 'utf8', timeout: 90_000, maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH, ...env, NO_COLOR: '1' },
  });
  assert.equal(r.status, 0, `${r.stderr}\n${r.stdout.slice(0, 500)}`);
  return { logs: `${r.stdout}\n${r.stderr}`, agents: JSON.parse(r.stdout.slice(r.stdout.indexOf('[\n'))) };
}

test('the package plugin, loaded from this folder as opencode loads a package, registers the same agents as the file-copy install and warns about nothing', { skip: BIN ? false : 'no opencode binary (set B2A_OPENCODE_BIN)' }, (t) => {
  const dir = tmpProject(t);
  const home = path.join(dir, 'home');
  const env = (data) => ({ HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'), XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache'), B2A_DATA_DIR: path.join(dir, data), B2A_RUNTIME: 'opencode' });
  const copied = path.join(dir, 'copied');
  const packaged = path.join(dir, 'packaged');
  fs.mkdirSync(copied, { recursive: true });
  fs.mkdirSync(packaged, { recursive: true });
  const install = cli(dir, ['opencode', 'install', '--project', copied], env('data-copied'));
  assert.equal(install.code, 0, install.stderr);
  fs.writeFileSync(path.join(packaged, 'opencode.jsonc'), `${JSON.stringify({ plugins: [{ package: ROOT, options: { selfImprove: 'local' } }] })}\n`);

  const viaFiles = listAgents(copied, env('data-copied'));
  const viaPackage = listAgents(packaged, env('data-packaged'));
  assert.doesNotMatch(viaPackage.logs, /failed to load plugin|ignored unsupported agent fields|level=(WARN|ERROR)|brief2app plugin:/i);
  assert.match(viaPackage.logs, new RegExp(`loading plugin.*entrypoint=file://${ROOT.replaceAll('\\', '\\\\')}/opencode/server\\.js`));
  assert.ok(!fs.existsSync(path.join(packaged, '.opencode')), 'nothing was copied into the project');
  const roles = fs.readdirSync(path.join(ROOT, 'agents'), { recursive: true }).filter((f) => f.endsWith('.md')).map((f) => path.basename(f, '.md'));
  const byId = (list) => Object.fromEntries(list.agents.map((a) => [a.id, a]));
  const [files, pack] = [byId(viaFiles), byId(viaPackage)];
  for (const role of roles) {
    assert.ok(pack[role], `${role} is registered by the package plugin`);
    for (const key of ['name', 'description', 'mode', 'system', 'permissions', 'model', 'steps', 'hidden', 'request']) assert.deepEqual(pack[role][key], files[role][key], `${role}.${key} is what the file-copy install gives`);
  }
  assert.ok(fs.existsSync(path.join(dir, 'data-packaged', 'skills', 'brief2app-build', 'SKILL.md')), 'the rendered skills are in the data dir');

  for (const data of ['data-copied', 'data-packaged']) spawnSync(BIN, ['service', 'stop'], { cwd: packaged, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH, ...env(data) } });
});

test('a 0.38 file-copy install (its pointer plugin declares the id brief2app) next to the package plugin: both load, and the package plugin removes the copies at its first start', { skip: BIN ? false : 'no opencode binary (set B2A_OPENCODE_BIN)' }, (t) => {
  const dir = tmpProject(t);
  const home = path.join(dir, 'home');
  const env = { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local', 'share'), XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_CACHE_HOME: path.join(home, '.cache'), B2A_DATA_DIR: path.join(dir, 'data'), B2A_RUNTIME: 'opencode' };
  const project = path.join(dir, 'app');
  fs.mkdirSync(project, { recursive: true });
  assert.equal(cli(dir, ['opencode', 'install', '--project', project], env).code, 0);

  const old = path.join(dir, 'old-0.38');
  fs.mkdirSync(path.join(old, 'opencode'), { recursive: true });
  fs.mkdirSync(path.join(old, 'lib', 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(old, 'opencode', 'plugin.mjs'), "export default { id: 'brief2app', async setup() { return undefined; } };\n");
  fs.writeFileSync(path.join(old, 'lib', 'runtime', 'opencode-plugin.mjs'), "export const PLUGIN_ID = 'brief2app';\n");
  const pointer = path.join(project, '.opencode', 'plugins', 'brief2app.js');
  fs.writeFileSync(pointer, `// generated by brief2app opencode install: edits are overwritten\nexport { default } from "file://${old}/opencode/plugin.mjs";\n`);
  const manifestFile = path.join(project, '.opencode', 'brief2app-install.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.files['plugins/brief2app.js'] = sha256(fs.readFileSync(pointer, 'utf8'));
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  fs.writeFileSync(path.join(project, 'opencode.jsonc'), `${JSON.stringify({ plugins: [{ package: ROOT, options: { selfImprove: 'local' } }] })}\n`);

  const r = spawnSync(BIN, ['debug', 'agents', '--standalone', '--print-logs'], { cwd: project, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH, ...env, NO_COLOR: '1' } });
  spawnSync(BIN, ['service', 'stop'], { cwd: project, encoding: 'utf8', timeout: 30_000, env: { PATH: process.env.PATH, ...env } });
  const logs = `${r.stdout}\n${r.stderr}`;
  assert.equal(r.status, 0, logs.slice(0, 800));
  assert.match(logs, /loading plugin.*plugins\/brief2app\.js/);
  assert.match(logs, new RegExp(`loading plugin.*entrypoint=file://${ROOT.replaceAll('\\', '\\\\')}/opencode/server\\.js`));
  assert.match(logs, /brief2app plugin: setup: migrated from v0 to v3 \(opencode-package-plugin\)/, 'the package plugin started and ran migration 003');
  assert.doesNotMatch(logs, /Duplicate plugin ID/);
  assert.ok(!fs.existsSync(pointer), 'the old pointer was removed');
  assert.ok(!fs.existsSync(path.join(project, '.opencode', 'agents')), 'the copied agents were removed');
});
