// The package surface (restructure plan 1.1): every path that Claude Code, opencode, a run folder or a person reads must
// exist and load, wherever the code behind it moves. A move that breaks one of these fails here first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT } from './helpers.mjs';

const at = (...p) => path.join(ROOT, ...p);
const json = (...p) => JSON.parse(fs.readFileSync(at(...p), 'utf8'));
const files = (dir, re) => fs.readdirSync(at(dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name), re) : re.test(e.name) ? [path.join(dir, e.name)] : []));

test('the Claude Code manifests exist and name the plugin', () => {
  assert.equal(json('.claude-plugin', 'plugin.json').name, 'brief2app');
  assert.ok(json('.claude-plugin', 'marketplace.json').plugins.length >= 1);
});

test('every hook command in hooks/hooks.json points at a script that exists', () => {
  const hooks = json('hooks', 'hooks.json').hooks;
  const scripts = Object.values(hooks).flat().flatMap((m) => m.hooks).map((h) => /\$\{CLAUDE_PLUGIN_ROOT\}\/(\S+?)"/.exec(h.command)[1]);
  assert.ok(scripts.length >= 6);
  for (const s of scripts) assert.ok(fs.existsSync(at(s)), s);
});

test('agent types derive from agents/<folder>/<role>.md', () => {
  const agents = files('agents', /\.md$/).filter((f) => f.split(path.sep).length === 3);
  assert.ok(agents.length >= 27, `${agents.length} agents`);
  for (const f of agents) assert.match(fs.readFileSync(at(f), 'utf8'), /^---\nname: /, f);
});

test('skills are skills/<name>/SKILL.md and workflows/*.js exist', () => {
  const skills = fs.readdirSync(at('skills'));
  assert.deepEqual(skills.sort(), ['approve', 'build', 'config', 'discover', 'onboard', 'retro', 'status']);
  for (const s of skills) assert.ok(fs.existsSync(at('skills', s, 'SKILL.md')), s);
  assert.deepEqual(fs.readdirSync(at('workflows')).sort(), ['gap-discovery.js', 'parallel-review.js']);
});

test('the opencode package entry points load and keep their default export shape', async () => {
  const exp = json('package.json').exports;
  assert.equal(exp['.'], './opencode/server.js');
  assert.equal(exp['./server'], './opencode/server.js');
  for (const f of ['opencode/server.js', 'opencode/plugin.mjs']) {
    const mod = await import(pathToFileURL(at(f)).href);
    assert.equal(typeof mod.default.id, 'string', f);
    assert.equal(typeof mod.default.setup, 'function', f);
  }
});

test('bin/brief2app.mjs is the CLI entry: version and help run', () => {
  assert.equal(json('package.json').bin.brief2app, 'bin/brief2app.mjs');
  const v = spawnSync(process.execPath, [at('bin', 'brief2app.mjs'), 'version'], { encoding: 'utf8' });
  assert.equal(v.status, 0);
  assert.equal(JSON.parse(v.stdout).version, json('package.json').version);
  const h = spawnSync(process.execPath, [at('bin', 'brief2app.mjs'), 'help'], { encoding: 'utf8' });
  assert.match(h.stdout, /^brief2app \d+\.\d+\.\d+\nUsage:/);
});

test('setup migrations, schemas, templates and defaults keep their folders', () => {
  assert.ok(files('migrations', /^\d{3}-.*\.mjs$/).length >= 3);
  for (const m of files('migrations', /\.mjs$/)) assert.ok(fs.existsSync(at(m)), m);
  assert.ok(files('schemas', /\.schema\.json$/).length >= 44);
  for (const f of ['templates/org-config.example.yaml', 'templates/opencode/skill-notes.md', 'defaults/org-config.default.yaml', 'defaults/nfr-checklist.md']) assert.ok(fs.existsSync(at(f)), f);
});
