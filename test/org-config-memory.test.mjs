// An org config given with --org-config is remembered in the workspace's .brief2app state, so later commands in either CLI use it
// without the flag; the flag, BRIEF2APP_ORG_CONFIG and the plugin option still win, and nothing outside .brief2app is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpProject, write, cli, FIX } from './helpers.mjs';
import { findOrgSource, parseRef, resolveConfig, ORG_LAYERS } from '../lib/core/config/resolve.mjs';
import * as memory from '../lib/core/config/org-memory.mjs';
import { orgTarget } from '../lib/core/improve/improve.mjs';

const org = (dir, name, extra = '') => write(path.join(dir, `${name}.yaml`), `schemaVersion: 1\norg: ${name}\n${extra}`);
const BRIEF = path.join(FIX, 'brief.md');
const CLAUDE = { B2A_RUNTIME: 'claude-code' };
const OPENCODE = { B2A_RUNTIME: 'opencode' };

test('remember keeps a local path absolute with its pin, a remote reference as given, and does not rewrite an identical entry', (t) => {
  const dir = tmpProject(t);
  assert.equal(memory.recall(dir), null);
  const a = memory.remember(dir, parseRef('org.yaml', dir), { runtime: 'opencode', now: Date.parse('2026-12-31T10:00:00Z') });
  assert.deepEqual([a.ref, a.runtime], [path.join(dir, 'org.yaml'), 'opencode']);
  assert.deepEqual(memory.recall(dir), { ref: path.join(dir, 'org.yaml'), rememberedAt: '2026-12-31T10:00:00.000Z', runtime: 'opencode' });
  const again = memory.remember(dir, parseRef('org.yaml', dir), { runtime: 'claude-code', now: Date.parse('2027-01-01T00:00:00Z') });
  assert.equal(again.rememberedAt, '2026-12-31T10:00:00.000Z', 'the same reference is not rewritten');
  const pin = 'a'.repeat(64);
  assert.equal(memory.remember(dir, parseRef(`org.yaml#sha256=${pin}`, dir)).ref, `${path.join(dir, 'org.yaml')}#sha256=${pin}`);
  assert.equal(memory.remember(dir, parseRef('github:acme/standards/org-config.yaml@main', dir)).ref, 'github:acme/standards/org-config.yaml@main');
  assert.equal(memory.remember(dir, parseRef("/tmp/it's.yaml", dir)), null, 'a quote cannot be kept');
  assert.equal(memory.forget(dir), true);
  assert.equal(memory.forget(dir), false);
  assert.equal(memory.recall(dir), null);
});

test('recall ignores a file that is not ours: another version, no reference, a reference with a line break, invalid JSON', (t) => {
  const dir = tmpProject(t);
  const file = path.join(dir, memory.MEMORY_FILE);
  for (const text of ['{ nope', '{"version":2,"ref":"/x.yaml"}', '{"version":1}', '{"version":1,"ref":"a\\nb"}', '{"version":1,"ref":"  "}']) {
    write(file, text);
    assert.equal(memory.recall(dir), null, text);
  }
  assert.deepEqual([memory.localPathOf('github:a/b/c.yaml@main'), memory.localPathOf('https://x.test/o.yaml'), memory.localPathOf('/a/o.yaml#sha256='.concat('b'.repeat(64)))], [null, null, '/a/o.yaml']);
  assert.equal(memory.present({ ref: 'https://x.test/o.yaml' }), true);
  assert.equal(memory.present({ ref: path.join(dir, 'gone.yaml') }), false);
});

test('source order: flag, env, plugin option, remembered, project file, managed; a remembered local file that is gone is skipped with a warning', (t) => {
  const dir = tmpProject(t);
  const flag = org(dir, 'flag');
  const env = org(dir, 'env');
  const uc = org(dir, 'uc');
  const mem = org(dir, 'mem');
  memory.remember(dir, parseRef(mem, dir));
  write(path.join(dir, '.brief2app', 'org-config.yaml'), 'schemaVersion: 1\norg: projectfile\n');
  assert.deepEqual(ORG_LAYERS, ['flag', 'env', 'userConfig', 'remembered', 'project-file']);
  assert.equal(findOrgSource({ flag, env: { BRIEF2APP_ORG_CONFIG: env }, userConfigPath: uc, projectRoot: dir }).layer, 'flag');
  assert.equal(findOrgSource({ env: { BRIEF2APP_ORG_CONFIG: env }, userConfigPath: uc, projectRoot: dir }).layer, 'env');
  assert.equal(findOrgSource({ env: {}, userConfigPath: uc, projectRoot: dir }).layer, 'userConfig');
  assert.deepEqual(findOrgSource({ env: {}, projectRoot: dir }), { layer: 'remembered', ref: mem });
  fs.rmSync(mem);
  const warnings = [];
  assert.equal(findOrgSource({ env: {}, projectRoot: dir, warnings }).layer, 'project-file');
  assert.match(warnings[0], /remembered for this workspace .*no longer exists.*setup org-config --forget/);
});

test('resolveConfig uses the remembered org config through the same chain: its values and locked keys apply, the layer is named', async (t) => {
  const dir = tmpProject(t);
  const mem = org(dir, 'mem', 'locked: [auth.provider]\nauth: { provider: auth0 }\n');
  memory.remember(dir, parseRef(mem, dir));
  const eff = await resolveConfig({ projectRoot: dir, env: {} });
  assert.equal(eff.config.org, 'mem');
  assert.equal(eff.sources.find((s) => s.layer === 'remembered').ref, mem);
  assert.equal(eff.provenance['auth.provider'], 'org:remembered');
  const attempted = await resolveConfig({ projectRoot: dir, env: {}, briefPreferences: { auth: { provider: 'cognito' } } });
  assert.equal(attempted.config.auth.provider, 'auth0');
  assert.equal(attempted.conflicts[0].key, 'auth.provider', 'a locked key of the remembered org config still holds');
  assert.equal((await resolveConfig({ projectRoot: dir, env: {}, flag: org(dir, 'flag') })).config.org, 'flag');
});

test('org-scoped proposals treat the remembered org config like the flag it came from', (t) => {
  const dir = tmpProject(t);
  const mem = org(dir, 'mem');
  assert.deepEqual(orgTarget([{ layer: 'remembered', ref: mem, sha256: 'x' }], dir), { kind: 'local', path: mem, pin: undefined, raw: mem });
});

test('init-run with --org-config remembers it: later commands in either CLI use it without the flag, and setup status says where it comes from', (t) => {
  const root = tmpProject(t);
  spawnSync('git', ['init', '-q'], { cwd: root });
  const mem = org(root, 'acme');
  const started = cli(root, ['init-run', '--brief', BRIEF, '--org-config', mem], OPENCODE);
  assert.equal(started.code, 0, started.stderr);
  assert.equal(started.json.orgConfigRemembered, mem);
  const entry = JSON.parse(fs.readFileSync(path.join(root, '.brief2app', 'org-config-source.json'), 'utf8'));
  assert.deepEqual([entry.ref, entry.runtime], [mem, 'opencode']);
  for (const env of [CLAUDE, OPENCODE]) {
    const show = cli(root, ['config', 'show'], env);
    assert.equal(show.json.config.org, 'acme', env.B2A_RUNTIME);
    assert.equal(show.json.sources.find((s) => s.layer === 'remembered').ref, mem);
    const status = cli(root, ['setup', 'status'], env);
    assert.deepEqual([status.json.orgConfig.inEffect, status.json.orgConfig.remembered.ref, status.json.orgConfig.remembered.exists], [{ layer: 'remembered', ref: mem }, mem, true]);
    assert.deepEqual(status.json.orgConfig.precedence, ['flag', 'env', 'userConfig', 'remembered', 'project-file', 'managed']);
  }
  const other = org(root, 'other');
  assert.equal(cli(root, ['config', 'show', '--org-config', other], CLAUDE).json.config.org, 'other', 'the flag wins');
  assert.equal(cli(root, ['config', 'show'], { ...CLAUDE, BRIEF2APP_ORG_CONFIG: other }).json.config.org, 'other', 'the environment wins');
  assert.equal(cli(root, ['config', 'show', '--user-org-config', other], CLAUDE).json.config.org, 'other', 'the plugin option wins');
  const viaOption = cli(root, ['setup', 'status', '--user-org-config', other], CLAUDE).json.orgConfig;
  assert.deepEqual([viaOption.inEffect.layer, viaOption.remembered.ref], ['userConfig', mem], 'status shows what wins and what is remembered');
  for (const f of ['.opencode', '.claude', 'opencode.jsonc', 'opencode.json']) assert.ok(!fs.existsSync(path.join(root, f)), `${f} was not written`);
  assert.equal(spawnSync('git', ['check-ignore', '--no-index', '-q', memory.MEMORY_FILE], { cwd: root }).status, 0, 'git ignores the memory file itself: it holds an absolute local path');
});

test('read-only commands and a flag that did not load do not remember; --forget clears it', (t) => {
  const root = tmpProject(t);
  const good = org(root, 'good');
  assert.equal(cli(root, ['config', 'show', '--org-config', good], CLAUDE).code, 0);
  assert.equal(cli(root, ['onboard', 'preflight', '--org-config', good], CLAUDE).code, 0);
  assert.equal(memory.recall(root), null, 'config show and onboard preflight read only');
  const bad = write(path.join(root, 'bad.yaml'), 'schemaVersion: 1\ncompanions: { ponytail: nope }\n');
  assert.notEqual(cli(root, ['init-run', '--brief', BRIEF, '--org-config', bad], CLAUDE).code, 0);
  assert.equal(memory.recall(root), null, 'an org config that does not validate is not kept');
  assert.equal(cli(root, ['init-run', '--brief', BRIEF, '--org-config', good], CLAUDE).code, 0);
  assert.equal(memory.recall(root).ref, good);
  const shown = cli(root, ['setup', 'org-config'], CLAUDE);
  assert.deepEqual([shown.json.inEffect.layer, shown.json.remembered.ref, shown.json.forgot], ['remembered', good, undefined]);
  const forgot = cli(root, ['setup', 'org-config', '--forget'], CLAUDE);
  assert.deepEqual([forgot.json.forgot, forgot.json.inEffect, forgot.json.remembered], [true, null, null]);
  assert.equal(cli(root, ['config', 'show'], CLAUDE).json.config.org, undefined);
  assert.equal(cli(root, ['setup', 'org-config', 'x'], CLAUDE).code, 64);
});

test('onboard init with --org-config remembers it for the workspace; a resume without the flag keeps what is remembered', (t) => {
  const root = tmpProject(t);
  fs.mkdirSync(path.join(root, 'api', '.git'), { recursive: true });
  const mem = org(root, 'acme', 'engines: { systemMap: off, impact: off }\n');
  const init = cli(root, ['onboard', 'init', '--project', 'shop', '--repos', 'api', '--org-config', mem], OPENCODE);
  assert.equal(init.code, 0, init.stderr);
  assert.equal(init.json.orgConfigRemembered, mem);
  assert.equal(memory.recall(root).ref, mem);
  const pre = cli(root, ['onboard', 'preflight', '--project', 'shop'], CLAUDE);
  assert.equal(pre.code, 0, pre.stderr);
  assert.equal(cli(root, ['config', 'show'], CLAUDE).json.config.org, 'acme');
});

test('a remembered local file that is gone warns and falls back; it never fails a run', (t) => {
  const root = tmpProject(t);
  const mem = org(root, 'acme');
  assert.equal(cli(root, ['init-run', '--brief', BRIEF, '--org-config', mem], CLAUDE).code, 0);
  fs.rmSync(mem);
  const show = cli(root, ['config', 'show'], CLAUDE);
  assert.equal(show.code, 0, show.stderr);
  assert.match(show.json.warnings[0], /no longer exists/);
  assert.equal(show.json.config.org, undefined);
  const status = cli(root, ['setup', 'status'], CLAUDE).json.orgConfig;
  assert.deepEqual([status.inEffect, status.remembered.exists, status.warnings.length], [null, false, 1]);
});

test('the session-start loader (both CLIs\' plugins) finds the remembered org config from the caches and files', async (t) => {
  const { loadConfigDetailed } = await import('../lib/core/profiles/agent-sync.mjs');
  const root = tmpProject(t);
  const mem = org(root, 'acme');
  memory.remember(root, parseRef(mem, root));
  const r = await loadConfigDetailed({ root, env: {} });
  assert.deepEqual([r.config.org, r.orgUnavailable], ['acme', false]);
  assert.equal((await loadConfigDetailed({ root, env: {}, userConfigPath: org(root, 'option') })).config.org, 'option', 'the plugin option wins');
});

test('a refused init-run still git-ignores the memory file they wrote', (t) => {
  const root = tmpProject(t);
  spawnSync('git', ['init', '-q'], { cwd: root });
  const mem = org(root, 'acme', 'companions: { ponytail: require }\n');
  const refused = cli(root, ['init-run', '--brief', BRIEF, '--org-config', mem], { ...OPENCODE, XDG_CONFIG_HOME: path.join(root, 'xdg'), HOME: root });
  assert.notEqual(refused.code, 0);
  assert.equal(memory.recall(root).ref, mem);
  assert.equal(spawnSync('git', ['check-ignore', '--no-index', '-q', memory.MEMORY_FILE], { cwd: root }).status, 0);
});

test('setup status separates the config a new run would use from the one an active run keeps', (t) => {
  const root = tmpProject(t);
  const a = org(root, 'a', 'setup: { autoMigrate: true }\n');
  const started = cli(root, ['init-run', '--brief', BRIEF, '--org-config', a], CLAUDE);
  assert.equal(started.code, 0, started.stderr);
  const b = org(root, 'b', 'setup: { autoMigrate: false }\n');
  const status = cli(root, ['setup', 'status', '--user-org-config', b], CLAUDE).json;
  assert.equal(status.autoMigrate, true, 'the values come from the active run, which started with a');
  assert.deepEqual([status.orgConfig.statusConfig.from, status.orgConfig.statusConfig.runId, status.orgConfig.statusConfig.sources], ['activeRun', started.json.runId, [{ layer: 'flag', ref: a }]]);
  assert.deepEqual([status.orgConfig.inEffect.layer, status.orgConfig.inEffect.ref], ['userConfig', b], 'a new run would use b');
  assert.equal(cli(root, ['setup', 'status'], CLAUDE).json.orgConfig.statusConfig.from, 'activeRun');
  const plain = tmpProject(t);
  assert.deepEqual(cli(plain, ['setup', 'status'], CLAUDE).json.orgConfig.statusConfig, { from: 'workspace' });
});

test('a sha256 pin is carried in the loaded source, so no layer (remembered included) accepts a proposal for a pinned org config', async (t) => {
  const root = tmpProject(t);
  const file = org(root, 'pinned');
  const pin = (await import('../lib/util/fsutil.mjs')).sha256(fs.readFileSync(file, 'utf8'));
  const eff = await resolveConfig({ projectRoot: root, env: {}, flag: `${file}#sha256=${pin}` });
  const source = eff.sources.find((x) => x.layer === 'flag');
  assert.equal(source.pin, pin);
  assert.match(orgTarget(eff.sources, root).reason, /pinned by sha256/);
  memory.remember(root, parseRef(`${file}#sha256=${pin}`, root));
  const viaMemory = await resolveConfig({ projectRoot: root, env: {} });
  assert.equal(viaMemory.sources.find((x) => x.layer === 'remembered').pin, pin);
  assert.match(orgTarget(viaMemory.sources, root).reason, /pinned by sha256/);
  const plain = await resolveConfig({ projectRoot: root, env: {}, flag: file });
  assert.equal(orgTarget(plain.sources, root).kind, 'local', 'an unpinned local file can still be updated');
});
