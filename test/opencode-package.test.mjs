// brief2app as opencode's package plugin (ADR-037): the options it reads, what it registers in memory (agents, skills,
// commands) against what the file-copy install writes, the guard hook, the file-copy install it never duplicates and the setup
// migration that removes one, and the package contract (package.json exports, the Claude Code manifests unchanged).
// opencode's plugin context is a fake shaped as in the server plugin docs (https://opencode.ai/docs/build/plugins/server);
// the guards, the catalog, the renderer, the setup engine and the migration are the real ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, tmpProject, write, cli } from './helpers.mjs';
import { parseFrontmatter } from '../lib/util/frontmatter.mjs';
import { discover } from '../lib/core/profiles/catalog.mjs';
import * as setup from '../lib/core/setup/setup-migrate.mjs';
import * as st from '../lib/core/run/state.mjs';
import * as inst from '../lib/hosts/opencode/install.mjs';
import * as pkg from '../lib/hosts/opencode/package.mjs';
import * as op from '../lib/hosts/opencode/plugin.mjs';
import { exportProfile } from '../lib/hosts/opencode/profile.mjs';
import * as prov from '../lib/core/profiles/agent-provenance.mjs';
import { sha256 } from '../lib/util/fsutil.mjs';

const guardsPromise = op.loadGuards();
const NOW = Date.parse('2026-12-31T10:00:00Z');
const read = (f) => fs.readFileSync(f, 'utf8');

/** The process env the plugin changes (runtime, package flag): restored after the test. */
function keepEnv(t) {
  const saved = { B2A_RUNTIME: process.env.B2A_RUNTIME, B2A_OPENCODE_PACKAGE: process.env.B2A_OPENCODE_PACKAGE };
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
}

/** What the plugin writes to stderr, as lines. */
function stderrLines(t) {
  const lines = [];
  t.mock.method(process.stderr, 'write', (chunk) => { lines.push(String(chunk).trimEnd()); return true; });
  return lines;
}

/** A fake plugin context with in-memory registries and the editors of opencode's transforms; `existing` pre-fills them. */
function fakeCtx(directory, { existing = {}, options } = {}) {
  const agents = new Map(Object.entries(existing.agents ?? {}));
  const skills = new Map(Object.entries(existing.skills ?? {}));
  const commands = new Map(Object.entries(existing.commands ?? {}));
  const hooks = [];
  const prompts = [];
  const subscribed = [];
  const ctx = {
    location: { directory }, options,
    agent: { transform: async (cb) => cb({ get: (id) => agents.get(id), update: (id, fn) => { const a = agents.get(id) ?? { id, name: id, mode: 'all', permissions: [] }; fn(a); agents.set(id, a); } }) },
    skill: { transform: async (cb) => cb({ get: (id) => skills.get(id), add: (s) => skills.set(s.id, s) }) },
    command: {
      list: async () => ({ location: {}, data: [...commands.values()].map(({ name, description }) => ({ name, description })) }),
      transform: async (cb) => cb({ add: (c) => commands.set(c.name, c) }),
    },
    tool: { hook: async (name, cb) => { hooks.push([name, cb]); return { dispose() {} }; } },
    event: { subscribe: (opts) => { subscribed.push(opts); return (async function* () { /* no events */ })(); } },
    session: { prompt: async (p) => { prompts.push(p); } },
  };
  return { ctx, agents, skills, commands, hooks, prompts, subscribed };
}

/** The core modules the plugin loads lazily, real unless overridden. */
const realCore = async (over = {}) => ({
  agentSync: await import('../lib/core/profiles/agent-sync.mjs'), resolve: await import('../lib/core/config/resolve.mjs'), profiles: await import('../lib/core/profiles/catalog.mjs'),
  session: await import('../lib/core/setup/session-start.mjs'), ...over,
});

const definition = (extra = {}) => pkg.packageDefinition({ root: ROOT, ensure: () => 'present', loadGuardsImpl: async () => guardsPromise, processEnv: {}, ...extra });

/** What `brief2app opencode install` of an older plugin wrote into a project, through the real CLI. */
function copiedInstall(t) {
  const dir = tmpProject(t);
  const project = path.join(dir, 'app');
  fs.mkdirSync(project, { recursive: true });
  const r = cli(dir, ['opencode', 'install', '--project', project], { B2A_RUNTIME: 'opencode' });
  assert.equal(r.code, 0, r.stderr);
  return { dir, project, base: path.join(project, '.opencode') };
}

test('parseOptions: orgConfig (or orgConfigPath) and selfImprove are read; a bad value or an unknown key is reported and ignored', () => {
  assert.deepEqual(pkg.parseOptions({ orgConfig: ' github:acme/cfg/org.yaml@main ', selfImprove: 'off' }), { options: { orgConfig: 'github:acme/cfg/org.yaml@main', selfImprove: 'off' }, warnings: [] });
  assert.deepEqual(pkg.parseOptions({ orgConfigPath: '/etc/org.yaml' }).options, { orgConfig: '/etc/org.yaml' });
  assert.deepEqual(pkg.parseOptions(undefined), { options: {}, warnings: [] });
  assert.deepEqual(pkg.parseOptions([1]), { options: {}, warnings: [] });
  assert.deepEqual(pkg.parseOptions({ orgConfig: '  ' }), { options: {}, warnings: [] });
  const bad = pkg.parseOptions({ orgConfig: "it's", selfImprove: 'maybe', strict: true });
  assert.deepEqual(bad.options, {});
  assert.equal(bad.warnings.length, 3);
  assert.match(bad.warnings.join('\n'), /unknown plugin option "strict"/);
  assert.match(bad.warnings.join('\n'), /orgConfig must be a string without a quote/);
  assert.match(bad.warnings.join('\n'), /selfImprove must be one of off, local, on/);
  assert.match(pkg.parseOptions({ orgConfig: 5 }).warnings[0], /orgConfig must be a string/);
});

test('modelRef and agentFromFile: provider/model#variant, ids with slashes, the base policy first', () => {
  assert.deepEqual(pkg.modelRef('anthropic/claude-sonnet-5-5'), { providerID: 'anthropic', id: 'claude-sonnet-5-5' });
  assert.deepEqual(pkg.modelRef('openrouter/anthropic/claude-opus#high'), { providerID: 'openrouter', id: 'anthropic/claude-opus', variant: 'high' });
  const text = exportProfile('---\nname: x\ndescription: Does x.\ntools: Read, Bash(git diff *)\nmaxTurns: 7\nmodel: sonnet\n---\nThe prompt.\n', { models: { x: 'openai/gpt-5#low' }, meta: false });
  const a = pkg.agentFromFile(text);
  assert.deepEqual([a.description, a.mode, a.system, a.model, a.steps], ['Does x.', 'subagent', 'The prompt.', { providerID: 'openai', id: 'gpt-5', variant: 'low' }, 7]);
  assert.deepEqual(a.permissions.slice(0, 4), [{ action: '*', resource: '*', effect: 'allow' }, { action: 'read', resource: '*.env', effect: 'ask' }, { action: 'read', resource: '*.env.*', effect: 'ask' }, { action: 'read', resource: '*.env.example', effect: 'allow' }]);
  assert.deepEqual(a.permissions.slice(4, 6), [{ action: '*', resource: '*', effect: 'deny' }, { action: 'read', resource: '*', effect: 'allow' }]);
  const open = pkg.agentFromFile('---\nname: y\ndescription: Y.\nmode: subagent\n---\nbody\n');
  assert.deepEqual([open.model, open.steps, open.permissions], [undefined, undefined, [...a.permissions.slice(0, 4)]], 'no tools list: the base policy alone, which allows every tool');
});

test('planPackage: every catalog agent as the install exports it, one skill and one command per skill, the rendered folders as a cache', (t) => {
  const dir = tmpProject(t);
  const project = path.join(dir, 'app');
  const data = path.join(dir, 'data');
  fs.mkdirSync(project, { recursive: true });
  const { profiles } = discover({ projectRoot: project, includeUser: false });
  const tiers = { build: 'anthropic/claude-sonnet-5-5' };
  const plan = pkg.planPackage({ pluginRoot: ROOT, dataDir: data, directory: project, profiles, tiers, orgConfigPath: 'github:acme/cfg/org.yaml@main', selfImprove: 'local' });
  const roles = fs.readdirSync(path.join(ROOT, 'agents'), { recursive: true }).filter((f) => f.endsWith('.md')).map((f) => path.basename(f, '.md')).sort();
  assert.deepEqual(plan.agents.map((a) => a.id), roles);
  const developer = plan.agents.find((a) => a.id === 'developer');
  assert.equal(developer.mode, 'subagent');
  assert.deepEqual(developer.model, { providerID: 'anthropic', id: 'claude-sonnet-5-5' }, 'the tier of the org config became the model');
  assert.ok(developer.system.includes('Developer'));
  assert.deepEqual(plan.skills.map((s) => s.id), ['brief2app-approve', 'brief2app-build', 'brief2app-config', 'brief2app-discover', 'brief2app-onboard', 'brief2app-retro', 'brief2app-status']);
  assert.deepEqual(plan.commands.map((c) => c.name), plan.skills.map((s) => s.id));
  const build = plan.skills.find((s) => s.id === 'brief2app-build');
  assert.equal(build.path, path.join(data, 'skills', 'brief2app-build', 'SKILL.md'));
  assert.ok(build.description.length > 20 && !build.content.startsWith('---'));
  assert.ok(!/\$\{CLAUDE_|\$\{user_config/.test(build.content), 'every Claude Code substitution is resolved');
  assert.ok(build.content.includes(ROOT) && build.content.includes(data), 'the plugin root and the data dir are this plugin\'s own');
  assert.ok(build.content.includes("--user-org-config 'github:acme/cfg/org.yaml@main'") || build.content.includes('github:acme/cfg/org.yaml@main'), 'the orgConfig option is in the skill text');
  const cmd = plan.commands.find((c) => c.name === 'brief2app-build');
  assert.match(cmd.template, /^Load the `brief2app-build` skill with the skill tool and follow it exactly\. Arguments: \$ARGUMENTS$/);
  assert.ok(plan.cache.some((c) => c.file.endsWith(path.join('brief2app-build', 'reference', 'phases.md'))), 'a skill\'s reference files are rendered too: they are read from disk');
  assert.ok(plan.cache.every((c) => c.file.startsWith(path.join(data, 'skills'))));
  const installPlan = inst.planInstall({ pluginRoot: ROOT, base: path.join(dir, 'oc'), dataDir: data, profiles, tiers, orgConfigPath: 'github:acme/cfg/org.yaml@main', selfImprove: 'local' }).plan;
  const installedAgents = installPlan.filter((p) => p.kind === 'agent');
  assert.equal(installedAgents.length, plan.agents.length);
  for (const f of installedAgents) {
    const { frontmatter, body } = parseFrontmatter(f.text);
    const a = plan.agents.find((x) => x.id === path.basename(f.file, '.md'));
    assert.deepEqual([a.description, a.system, a.mode], [frontmatter.description, body.trim(), frontmatter.mode], a.id);
    assert.deepEqual(a.permissions.slice(4), frontmatter.permissions ?? [], a.id);
  }
});

test('planPackage leaves a generated profile and a project file in .opencode/agents to their files, and registers a profile in opencode format that is elsewhere, as it is', (t) => {
  const dir = tmpProject(t);
  const project = path.join(dir, 'app');
  const mine = write(path.join(project, '.opencode', 'agents', 'my-dev.md'), '---\nname: my-dev\ndescription: Mine.\ntools: Read\nx-brief2app:\n  role: my-dev\n---\nbody\n');
  write(path.join(project, '.claude', 'agents', 'shop-developer.md'), '---\nname: shop-developer\ndescription: Shop.\ntools: Read\nx-brief2app:\n  role: shop-developer\n---\nbody\n');
  const generated = write(path.join(dir, 'gen', 'api-developer.md'), prov.stamp('---\nname: api-developer\ndescription: Api.\ntools: Read\nx-brief2app:\n  role: api-developer\n---\nbody\n', { kind: 'developer', role: 'api-developer', ref: {}, sources: {} }));
  const native = write(path.join(dir, 'gen', 'native.md'), '---\nname: native\ndescription: Native.\nmode: subagent\n---\nbody\n');
  const profiles = {
    'my-dev': { file: mine }, 'api-developer': { file: generated }, native: { file: native },
    'shop-developer': { file: path.join(project, '.claude', 'agents', 'shop-developer.md') },
  };
  const plan = pkg.planPackage({ pluginRoot: ROOT, dataDir: path.join(dir, 'data'), directory: project, profiles });
  assert.deepEqual(plan.agents.map((a) => a.id), ['native', 'shop-developer'], 'a Claude Code project profile is exported and a native one outside .opencode/agents (an org extension) is registered; the two others are files opencode reads itself or already has');
  assert.deepEqual(plan.agents.find((a) => a.id === 'native').system, 'body');
});

test('writeSkillCache writes only what changed and drops the folder of a skill that is gone', (t) => {
  const dir = tmpProject(t);
  const skillsDir = path.join(dir, 'skills');
  const a = { file: path.join(skillsDir, 'brief2app-a', 'SKILL.md'), text: 'a' };
  const b = { file: path.join(skillsDir, 'brief2app-b', 'SKILL.md'), text: 'b' };
  write(path.join(skillsDir, 'other', 'SKILL.md'), 'not ours');
  pkg.writeSkillCache({ cache: [a, b], skillsDir });
  const mtime = fs.statSync(a.file).mtimeMs;
  pkg.writeSkillCache({ cache: [a, b], skillsDir });
  assert.equal(fs.statSync(a.file).mtimeMs, mtime, 'unchanged file not rewritten');
  pkg.writeSkillCache({ cache: [{ ...a, text: 'a2' }], skillsDir });
  assert.deepEqual([read(a.file), fs.existsSync(path.join(skillsDir, 'brief2app-b')), read(path.join(skillsDir, 'other', 'SKILL.md'))], ['a2', false, 'not ours']);
});

test('setup registers every agent, skill and command, installs the guard hook and the idle subscription, and the command runs its skill with the arguments', async (t) => {
  keepEnv(t);
  const project = path.join(tmpProject(t), 'app');
  fs.mkdirSync(project, { recursive: true });
  st.createRun(project, { runId: '20261231-100000-abcdef' });
  const lines = stderrLines(t);
  const fake = fakeCtx(project);
  const before = { runtime: process.env.B2A_RUNTIME, package: process.env.B2A_OPENCODE_PACKAGE };
  const cleanup = await definition().setup(fake.ctx);
  assert.deepEqual(lines, []);
  assert.equal(process.env.B2A_RUNTIME, before.runtime, 'setup never writes the process environment');
  assert.equal(process.env.B2A_OPENCODE_PACKAGE, before.package);
  const roles = fs.readdirSync(path.join(ROOT, 'agents'), { recursive: true }).filter((f) => f.endsWith('.md')).map((f) => path.basename(f, '.md')).sort();
  assert.deepEqual([...fake.agents.keys()].sort(), roles);
  assert.deepEqual([...fake.skills.keys()].sort(), ['brief2app-approve', 'brief2app-build', 'brief2app-config', 'brief2app-discover', 'brief2app-onboard', 'brief2app-retro', 'brief2app-status']);
  assert.deepEqual([...fake.commands.keys()].sort(), [...fake.skills.keys()].sort());
  assert.ok(fs.existsSync(fake.skills.get('brief2app-build').path), 'the rendered skill folder exists in the data dir');
  assert.equal(fake.agents.get('code-reviewer').mode, 'subagent');
  assert.deepEqual(fake.hooks.map(([n]) => n), ['execute.before']);
  assert.deepEqual(fake.subscribed.map((s) => s.types), [['session.status']]);
  await assert.rejects(fake.hooks[0][1]({ tool: 'shell', input: { command: 'git gc --prune=now' }, sessionID: 's', agent: 'developer' }), /^Error: brief2app: command "git" can modify files/);
  await fake.commands.get('brief2app-status').execute({ sessionID: 'ses_9', prompt: { text: 'run-1', attachments: [] }, delivery: 'queue' });
  assert.deepEqual(fake.prompts, [{ text: 'Load the `brief2app-status` skill with the skill tool and follow it exactly. Arguments: run-1', attachments: [], sessionID: 'ses_9', delivery: 'queue' }]);
  assert.equal(typeof cleanup, 'function');
  cleanup();
  assert.equal(fake.subscribed[0].signal.aborted, true);
  assert.ok(!fs.existsSync(path.join(project, '.opencode')), 'nothing is copied into the project');
});

test('setup reads the plugin options: orgConfig and selfImprove reach the skills, the org config reaches the agents; bad ones warn', async (t) => {
  keepEnv(t);
  const project = path.join(tmpProject(t), 'app');
  write(path.join(project, 'org.yaml'), 'schemaVersion: 1\nagents:\n  models:\n    architect: openai/gpt-5#high\n');
  const lines = stderrLines(t);
  const fake = fakeCtx(project, { options: { orgConfig: path.join(project, 'org.yaml'), selfImprove: 'off', strict: true } });
  await definition().setup(fake.ctx);
  assert.deepEqual(fake.agents.get('architect').model, { providerID: 'openai', id: 'gpt-5', variant: 'high' });
  const text = fake.skills.get('brief2app-build').content;
  assert.ok(text.includes(path.join(project, 'org.yaml')) && /\boff\b/.test(text), 'both options are in the rendered skill');
  assert.deepEqual(lines.filter((l) => /unknown plugin option/.test(l)), ['brief2app plugin: unknown plugin option "strict" (known: orgConfig, selfImprove)']);
  const none = fakeCtx(project);
  await definition().setup(none.ctx);
  assert.equal(none.agents.get('architect').model, undefined, 'without the option and without org config the agent inherits the session\'s model');
});

test('setup takes the project org config and profile extension too: an org profile becomes an agent next to the plugin\'s', async (t) => {
  keepEnv(t);
  const dir = tmpProject(t);
  const project = path.join(dir, 'app');
  const ext = path.join(dir, 'ext');
  write(path.join(ext, 'org-qa.md'), '---\nname: org-qa\ndescription: The org QA.\ntools: Read\nx-brief2app:\n  role: org-qa\n  tier: customer\n  modelTier: build\n  goals:\n    - Answer\n  inputs:\n    - { artifact: brief, schema: brief.schema.json }\n  outputs:\n    - { artifact: persona-feedback, schema: persona-feedback.schema.json }\n  budget: { maxTokens: 1000, maxUsd: 0.1 }\n---\nOrg body.\n');
  write(path.join(project, '.brief2app', 'org-config.yaml'), `schemaVersion: 1\nextensions:\n  agentProfiles: ${ext}\n`);
  const fake = fakeCtx(project);
  await definition().setup(fake.ctx);
  assert.equal(fake.agents.get('org-qa').system, 'Org body.');
  assert.ok(fake.agents.has('developer'));
});

test('setup never registers an id that exists: a file the person wrote, a skill and a command that are already there', async (t) => {
  keepEnv(t);
  const project = path.join(tmpProject(t), 'app');
  fs.mkdirSync(project, { recursive: true });
  const mine = { id: 'developer', name: 'developer', description: 'mine', mode: 'subagent', permissions: [] };
  const fake = fakeCtx(project, { existing: { agents: { developer: mine }, skills: { 'brief2app-build': { id: 'brief2app-build', description: 'mine' } }, commands: { 'brief2app-build': { name: 'brief2app-build', description: 'mine' } } } });
  await definition().setup(fake.ctx);
  assert.equal(fake.agents.get('developer').description, 'mine');
  assert.equal(fake.skills.get('brief2app-build').description, 'mine');
  assert.equal(fake.commands.get('brief2app-build').description, 'mine');
  assert.equal(fake.agents.size, 27);
  assert.equal(fake.skills.size, 7);
  assert.equal(fake.commands.size, 7);
});

test('registerAll: a registration that fails is reported, the others still happen; an older opencode without a transform is skipped', async () => {
  const warned = [];
  const plan = { agents: [{ id: 'a', description: 'A' }], skills: [{ id: 's' }], commands: [{ name: 'c', description: 'C', template: 'x' }] };
  const ctx = {
    agent: { transform: async () => { throw new Error('no agents here'); } },
    skill: { transform: async (cb) => cb({ get: () => undefined, add() {} }) },
  };
  const counts = await pkg.registerAll(ctx, plan, { warn: (l) => warned.push(l) });
  assert.deepEqual(counts, { agents: 0, skills: 1, commands: 0 });
  assert.deepEqual(warned, ['could not register the agents: no agents here']);
});

test('setup: a failure while registering is reported and the guards still run; a broken core import is the one thing that stops it', async (t) => {
  keepEnv(t);
  const project = path.join(tmpProject(t), 'app');
  fs.mkdirSync(project, { recursive: true });
  const lines = stderrLines(t);
  const fake = fakeCtx(project);
  await definition({ core: async () => realCore({ profiles: { ...(await import('../lib/core/profiles/catalog.mjs')), discover: () => { throw new Error('catalog broke'); } } }) }).setup(fake.ctx);
  assert.ok(lines.some((l) => /could not register the agents, skills and commands: catalog broke/.test(l)), lines.join('\n'));
  assert.deepEqual(fake.hooks.map(([n]) => n), ['execute.before']);
  await assert.rejects(definition({ core: async () => { throw new Error('boom'); } }).setup(fakeCtx(project).ctx), /boom/);
});

test('a command inserts its arguments as typed: dollar sequences in them are not replacement patterns', async (t) => {
  keepEnv(t);
  const project = path.join(tmpProject(t), 'app');
  fs.mkdirSync(project, { recursive: true });
  const fake = fakeCtx(project);
  await definition().setup(fake.ctx);
  const typed = 'pay $$5 and a $& b and $1 and $ARGUMENTS';
  await fake.commands.get('brief2app-status').execute({ sessionID: 'ses_9', prompt: { text: typed, attachments: [] }, delivery: 'queue' });
  assert.ok(fake.prompts[0].text.endsWith(`Arguments: ${typed}`), fake.prompts[0].text);
});

test('setup starts the guards before the catalog is loaded: a slow catalog never leaves a session unguarded', async (t) => {
  keepEnv(t);
  const project = path.join(tmpProject(t), 'app');
  fs.mkdirSync(project, { recursive: true });
  const fake = fakeCtx(project);
  const seen = [];
  const profiles = { ...(await import('../lib/core/profiles/catalog.mjs')), discover: (o) => { seen.push(fake.hooks.length); return discover(o); } };
  await definition({ core: async () => realCore({ profiles }) }).setup(fake.ctx);
  assert.deepEqual(seen, [1], 'the guard hook was installed when the catalog was read');
  assert.ok(fake.agents.size > 0);
});

test('deadlineFetch: one deadline for every request of the profile refresh, which then fails so the cached snapshot is used', async () => {
  const slow = (url, init) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ ok: true, url }), 30);
    init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal.reason); });
  });
  const f = pkg.deadlineFetch(slow, 70);
  assert.equal((await f('a', {})).url, 'a');
  assert.equal((await f('b', {})).url, 'b');
  await assert.rejects(f('c', {}), /the profile refresh took longer than 70 ms/);
  f.done();
  const quick = pkg.deadlineFetch(slow, 1000);
  const own = new AbortController();
  const pending = quick('d', { signal: own.signal });
  own.abort(new Error('caller gave up'));
  await assert.rejects(pending, /caller gave up/);
  quick.done();
});

test('loadCatalog gives the profile refresh one overall deadline and, when it passes, the plugin and project profiles still load', async (t) => {
  const project = path.join(tmpProject(t), 'app');
  fs.mkdirSync(project, { recursive: true });
  const warned = [];
  const profiles = await pkg.loadCatalog({
    directory: project, config: { extensions: { agentProfiles: 'github:acme/profiles/agents' } }, env: process.env, discover, warn: (l) => warned.push(l), deadlineMs: 40,
    fetchImpl: (url, init) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ ok: true, json: async () => [], text: async () => '', status: 200 }), 25);
      init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal.reason); });
    }),
    fetchProfileDir: async (ref, o) => { for (let i = 0; i < 4; i += 1) await o.fetchImpl(`https://x/${i}`, {}); return '/never'; },
  });
  assert.ok(profiles.developer);
  assert.deepEqual(warned, ['the org profile extension github:acme/profiles/agents is not available: the profile refresh took longer than 40 ms']);
});

test('loadOrgConfig: the cache first, one bounded network attempt when an org config is configured but was not loaded, whatever the offline loader returned', async (t) => {
  const calls = [];
  const deps = (over = {}) => ({
    directory: '/p', env: {}, options: { orgConfig: 'github:a/b/c.yaml' },
    loadConfigDetailed: async (o) => { calls.push(['load', o.userConfigPath, o.userSelfImprove]); return { config: null, orgUnavailable: true }; },
    resolveConfig: async () => { calls.push(['resolve']); return { config: { agents: { tiers: { build: 'x/y' } } } }; }, ...over,
  });
  assert.deepEqual((await pkg.loadOrgConfig(deps())).agents.tiers, { build: 'x/y' });
  assert.deepEqual(calls, [['load', 'github:a/b/c.yaml', undefined], ['resolve']]);
  calls.length = 0;
  assert.deepEqual(await pkg.loadOrgConfig(deps({ loadConfigDetailed: async () => ({ config: { cached: true }, orgUnavailable: false }) })), { cached: true });
  assert.deepEqual(calls, []);
  const warned = [];
  assert.deepEqual(await pkg.loadOrgConfig(deps({ loadConfigDetailed: async () => ({ config: { defaults: true }, orgUnavailable: true }), resolveConfig: async () => { throw new Error('offline'); }, warn: (l) => warned.push(l) })), { defaults: true }, 'the defaults the offline loader fell back to stay');
  assert.deepEqual(warned, ['the org config could not be loaded, so the plugin runs without it: offline']);
  assert.equal(await pkg.loadOrgConfig(deps({ resolveConfig: () => new Promise(() => { setTimeout(() => {}, 1000).unref(); }), timeoutMs: 20 })), null, 'a hung fetch does not hold the plugin up');
  const project = path.join(tmpProject(t), 'app');
  fs.mkdirSync(project, { recursive: true });
  const real = await import('../lib/core/profiles/agent-sync.mjs');
  const attempts = [];
  const config = await pkg.loadOrgConfig({
    directory: project, env: process.env, options: { orgConfig: 'https://org.example.test/org-config.yaml' }, loadConfigDetailed: real.loadConfigDetailed,
    resolveConfig: async (o) => { attempts.push(o.userConfigPath); return { config: { agents: { models: { architect: 'openai/gpt-5' } } } }; },
  });
  assert.deepEqual(attempts, ['https://org.example.test/org-config.yaml'], 'the real offline loader answers the built-in defaults for an uncached https org config: that is not loaded, so the network is tried');
  assert.equal(config.agents.models.architect, 'openai/gpt-5');
  const none = await real.loadConfigDetailed({ root: project, env: { ...process.env } });
  assert.deepEqual([none.orgUnavailable, !!none.config], [false, true], 'no org config configured: the defaults are the answer');
});

test('loadOrgConfig: a cached top-level org config whose extends source is not cached is not loaded, so the online attempt runs', async (t) => {
  const project = path.join(tmpProject(t), 'app');
  fs.mkdirSync(project, { recursive: true });
  const top = 'https://org.example.test/org-config.yaml';
  const { resolveConfig } = await import('../lib/core/config/resolve.mjs');
  const { fakeFetch } = await import('./helpers.mjs');
  const noCreds = () => ({ source: 'none', canCreatePr: false });
  const seeded = await resolveConfig({ projectRoot: project, flag: top, creds: noCreds, env: {}, fetchImpl: fakeFetch({ [top]: { body: 'schemaVersion: 1\nextends: [base.yaml]\n' } }) });
  assert.deepEqual(seeded.sources.map((x) => x.layer), ['defaults'], 'the failed chain is not reported as applied');
  assert.ok(seeded.warnings.some((w) => /unavailable/.test(w)));
  const real = await import('../lib/core/profiles/agent-sync.mjs');
  const detailed = await real.loadConfigDetailed({ root: project, env: process.env, userConfigPath: top });
  assert.equal(detailed.orgUnavailable, true, 'the top level is cached but its base is not');
  const attempts = [];
  const config = await pkg.loadOrgConfig({
    directory: project, env: process.env, options: { orgConfig: top }, loadConfigDetailed: real.loadConfigDetailed,
    resolveConfig: async (o) => { attempts.push(o.userConfigPath); return { config: { agents: { models: { architect: 'openai/gpt-5' } } } }; },
  });
  assert.deepEqual(attempts, [top]);
  assert.equal(config.agents.models.architect, 'openai/gpt-5');
  const full = fakeFetch({ [top]: { body: 'schemaVersion: 1\nextends: [base.yaml]\n' }, 'https://org.example.test/base.yaml': { body: 'schemaVersion: 1\norg: acme\n' } });
  await resolveConfig({ projectRoot: project, flag: top, creds: noCreds, env: {}, fetchImpl: full });
  assert.equal((await real.loadConfigDetailed({ root: project, env: process.env, userConfigPath: top })).orgUnavailable, false, 'the whole chain is cached now');
});

test('loadCatalog: an org extension that cannot be fetched is a warning, the catalog still has the plugin\'s and the project\'s profiles', async (t) => {
  const project = path.join(tmpProject(t), 'app');
  fs.mkdirSync(project, { recursive: true });
  const warned = [];
  const profiles = await pkg.loadCatalog({
    directory: project, config: { extensions: { agentProfiles: 'github:acme/profiles/agents' } }, env: process.env, discover,
    fetchProfileDir: async () => { throw new Error('HTTP 404'); }, warn: (l) => warned.push(l),
  });
  assert.ok(profiles.developer);
  assert.deepEqual(warned, ['the org profile extension github:acme/profiles/agents is not available: HTTP 404']);
});

test('an install that is still there: with its pointer the package plugin warns once and registers nothing; without it, it registers what is not a file', async (t) => {
  keepEnv(t);
  const { project, base } = copiedInstall(t);
  const lines = stderrLines(t);
  const fake = fakeCtx(project);
  const noMigration = { core: () => realCore({ session: { sessionStart: async () => ({ warnings: [] }) } }) };
  const result = await definition(noMigration).setup(fake.ctx);
  assert.equal(result, undefined);
  assert.deepEqual([fake.agents.size, fake.skills.size, fake.commands.size, fake.hooks.length], [0, 0, 0, 0], 'the pointer plugin of the install provides everything');
  const warnings = lines.filter((l) => /file-copy install/.test(l));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /still active next to the package plugin.*registers nothing this session/);
  assert.ok(warnings[0].includes(base));
  fs.rmSync(path.join(base, 'plugins', 'brief2app.js'));
  const again = fakeCtx(project);
  lines.length = 0;
  await definition(noMigration).setup(again.ctx);
  assert.equal(again.agents.size, 27);
  assert.equal(again.hooks.length, 1);
  assert.equal(lines.filter((l) => /file-copy install/.test(l)).length, 1);
  assert.match(lines.find((l) => /file-copy install/.test(l)), /still has files of the file-copy install \(edited by hand\)/);
});

test('a user-wide install counts too: its pointer defers the package plugin and its uninstall is named', (t) => {
  const dir = tmpProject(t);
  const xdg = path.join(dir, 'xdg');
  write(path.join(xdg, 'opencode', inst.MANIFEST), JSON.stringify({ version: 1, files: {} }));
  write(path.join(xdg, 'opencode', 'plugins', 'brief2app.js'), 'x');
  const found = pkg.copiedInstalls({ directory: path.join(dir, 'app'), env: { XDG_CONFIG_HOME: xdg } });
  assert.deepEqual(found.map((i) => [i.scope, i.pointer, i.manifest]), [['global', true, true]]);
  assert.match(pkg.copiedWarning(found, { deferred: true }), /opencode uninstall --global/);
  assert.match(pkg.copiedWarning([], { deferred: true }), /was removed by the setup migration.*registers nothing until opencode restarts/);
  assert.equal(pkg.copiedWarning([], { deferred: false }), null);
});

test('migration 003: with the package plugin active it removes the unedited files of the install, backs them up, keeps and warns about an edited one, and removes the emptied folders', async (t) => {
  const { project, base } = copiedInstall(t);
  const edited = path.join(base, 'agents', 'architect.md');
  fs.appendFileSync(edited, 'my own line\n');
  const before = Object.keys(JSON.parse(read(path.join(base, inst.MANIFEST))).files);
  const env = { ...process.env, B2A_OPENCODE_PACKAGE: '1' };
  const dry = await setup.migrate({ root: project, env, dryRun: true });
  assert.deepEqual(dry.plans.filter((p) => p.name === 'opencode-package-plugin').map((p) => [p.needed, p.steps.length]), [[true, before.length]], 'every file but the edited one, and the manifest rewrite');
  assert.ok(fs.existsSync(path.join(base, 'plugins', 'brief2app.js')), 'a dry run writes nothing');
  const r = await setup.migrate({ root: project, env, now: NOW });
  assert.equal(r.status, 'migrated');
  assert.ok(r.migrated.some((m) => m.name === 'opencode-package-plugin' && /the package plugin provides \d+ files/.test(m.detail)));
  assert.ok(r.warnings.some((w) => w.includes('.opencode/agents/architect.md was edited by hand, so it stays')), JSON.stringify(r.warnings));
  const left = fs.readdirSync(base, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(base, path.join(e.parentPath, e.name)).split(path.sep).join('/'));
  assert.deepEqual(left.sort(), ['agents/architect.md', inst.MANIFEST], 'only the edited agent and the manifest that still owns it');
  assert.deepEqual(Object.keys(JSON.parse(read(path.join(base, inst.MANIFEST))).files), ['agents/architect.md']);
  assert.ok(!fs.existsSync(path.join(base, 'skills')), 'no empty skill folders');
  const backup = setup.backups(project).at(-1);
  assert.equal(backup.migrations.at(-1), 'opencode-package-plugin');
  assert.ok(fs.existsSync(path.join(setup.backupsDir(project), backup.ts, 'files', '.opencode', 'plugins', 'brief2app.js')), 'the pointer is in the backup');
  const again = await setup.migrate({ root: project, env, now: NOW + 1 });
  assert.equal(again.status, 'up-to-date', 'the edited file alone is not a reason to migrate again');
  setup.rollback({ root: project, ts: backup.ts });
  assert.ok(fs.existsSync(path.join(base, 'plugins', 'brief2app.js')) && fs.existsSync(path.join(base, 'skills', 'brief2app-build', 'SKILL.md')), 'rollback restores the install');
});

test('a symlink inside the install never leads outside it: a linked skill folder, agents folder or file with a matching hash survives uninstall, migration, prune and managedFiles', async (t) => {
  const outsideOf = (project) => {
    const outside = path.join(project, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'foreign.txt'), 'not yours\n');
    return outside;
  };
  const plant = ({ project, base }) => {
    const outside = outsideOf(project);
    const hash = sha256('not yours\n');
    fs.symlinkSync(outside, path.join(base, 'skills', 'link'));
    fs.symlinkSync(path.join(outside, 'foreign.txt'), path.join(base, 'agents', 'linked-file.md'));
    const mf = path.join(base, inst.MANIFEST);
    const m = JSON.parse(read(mf));
    Object.assign(m.files, { 'skills/link/foreign.txt': hash, 'agents/linked-file.md': hash });
    fs.writeFileSync(mf, JSON.stringify(m));
    return outside;
  };
  const a = copiedInstall(t);
  const outsideA = plant(a);
  assert.equal(inst.ownedPath(a.base, 'skills/link/foreign.txt'), null);
  assert.equal(inst.ownedPath(a.base, 'agents/linked-file.md'), null);
  assert.ok(inst.ownedPath(a.base, 'plugins/brief2app.js'), 'a real file of the install is owned');
  const dry = inst.uninstall(a.base, { dryRun: true });
  assert.ok(!dry.removed.some((k) => k.includes('link')) && !dry.kept.some((k) => k.includes('link')));
  inst.uninstall(a.base);
  assert.equal(read(path.join(outsideA, 'foreign.txt')), 'not yours\n');
  assert.ok(fs.lstatSync(path.join(a.base, 'skills', 'link')).isSymbolicLink(), 'the link itself is not ours to prune either');
  const b = copiedInstall(t);
  const outsideB = plant(b);
  const r = await setup.migrate({ root: b.project, env: { ...process.env, B2A_OPENCODE_PACKAGE: '1' }, now: NOW });
  assert.equal(r.status, 'migrated');
  assert.equal(read(path.join(outsideB, 'foreign.txt')), 'not yours\n');
  const c = copiedInstall(t);
  const outsideC = outsideOf(c.project);
  fs.rmSync(path.join(c.base, 'skills'), { recursive: true });
  fs.symlinkSync(outsideC, path.join(c.base, 'skills'));
  const before = fs.readdirSync(outsideC);
  inst.uninstall(c.base);
  inst.pruneEmptyDirs(c.base);
  assert.deepEqual(fs.readdirSync(outsideC), before, 'a linked skills folder is neither read, removed from nor pruned');
  const managed = [...(await import('../lib/hosts/opencode/adapter.mjs')).create({ ...process.env, B2A_RUNTIME: 'opencode' }).managedFiles(b.project).keys()];
  assert.ok(!managed.some((f) => f.includes(`${path.sep}link${path.sep}`) || f.endsWith('linked-file.md')));
});

test('migration 003 keeps a whole skill folder when one of its files was edited: the edited SKILL.md still reads its reference files', async (t) => {
  const { project, base } = copiedInstall(t);
  const skill = path.join(base, 'skills', 'brief2app-build');
  const companions = fs.readdirSync(skill, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name !== 'SKILL.md').map((e) => path.relative(base, path.join(e.parentPath, e.name)).split(path.sep).join('/'));
  assert.ok(companions.length > 0, 'the build skill has reference files');
  fs.appendFileSync(path.join(skill, 'SKILL.md'), 'my own line\n');
  const r = await setup.migrate({ root: project, env: { ...process.env, B2A_OPENCODE_PACKAGE: '1' }, now: NOW });
  assert.equal(r.status, 'migrated');
  for (const c of companions) {
    assert.ok(fs.existsSync(path.join(base, ...c.split('/'))), `${c} stays with the edited SKILL.md`);
    assert.ok(r.warnings.some((w) => w.includes(`.opencode/${c} stays with the edited file of its skill folder`)), c);
  }
  assert.ok(!fs.existsSync(path.join(base, 'skills', 'brief2app-status')), 'the other skills went');
  assert.deepEqual(Object.keys(JSON.parse(read(path.join(base, inst.MANIFEST))).files).sort(), ['skills/brief2app-build/SKILL.md', ...companions].sort());
  assert.equal((await setup.migrate({ root: project, env: { ...process.env, B2A_OPENCODE_PACKAGE: '1' }, now: NOW + 1 })).status, 'up-to-date');
  const u = inst.uninstall(base, { dryRun: true });
  assert.deepEqual([u.removed, u.kept, u.held.sort()], [[], ['skills/brief2app-build/SKILL.md'], [...companions].sort()]);
});

test('migration 003 drops a manifest entry only when its file is really gone: a file changed between the plan and the removal keeps its record', async (t) => {
  const { project, base } = copiedInstall(t);
  const { default: m003 } = await import('../migrations/003-opencode-package-plugin.mjs');
  const racing = { ...m003, apply: (ctx, plan) => { fs.appendFileSync(path.join(base, 'plugins', 'brief2app.js'), '// edited meanwhile\n'); return m003.apply(ctx, plan); } };
  const r = await setup.migrate({ root: project, env: { ...process.env, B2A_OPENCODE_PACKAGE: '1' }, migrations: [racing], now: NOW });
  assert.equal(r.status, 'migrated');
  assert.ok(fs.existsSync(path.join(base, 'plugins', 'brief2app.js')), 'the guard kept the changed pointer');
  assert.deepEqual(Object.keys(JSON.parse(read(path.join(base, inst.MANIFEST))).files), ['plugins/brief2app.js'], 'so the manifest still owns it, and uninstall can find the install');
  assert.equal(inst.uninstall(base, { dryRun: true }).found, true);
});

test('a manifest entry outside the install folders is never read, removed or pruned: ../foreign.txt with a matching hash survives uninstall and migration', async (t) => {
  assert.deepEqual(['agents/a.md', 'skills/x/SKILL.md', 'skills/x/reference/y.md', 'plugins/brief2app.js'].map(inst.ownedKey), [true, true, true, true]);
  assert.deepEqual(['../foreign.txt', 'agents/../../foreign.txt', '/etc/passwd', 'foreign.txt', 'other/a.md', 'agents//a.md', 'agents/./a.md', 'agents\\..\\x', ''].map(inst.ownedKey), [false, false, false, false, false, false, false, false, false]);
  const { project, base } = copiedInstall(t);
  const foreign = path.join(project, 'foreign.txt');
  fs.writeFileSync(foreign, 'not yours\n');
  const manifestFile = path.join(base, inst.MANIFEST);
  const manifest = JSON.parse(read(manifestFile));
  manifest.files['../foreign.txt'] = sha256('not yours\n');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const u = inst.uninstall(base, { dryRun: true });
  assert.ok(!u.removed.includes('../foreign.txt') && !u.kept.includes('../foreign.txt'));
  inst.uninstall(base);
  assert.equal(read(foreign), 'not yours\n');
  const again = copiedInstall(t);
  fs.writeFileSync(path.join(again.project, 'foreign.txt'), 'not yours\n');
  const mf = path.join(again.base, inst.MANIFEST);
  const m2 = JSON.parse(read(mf));
  m2.files['../foreign.txt'] = sha256('not yours\n');
  fs.writeFileSync(mf, JSON.stringify(m2));
  const r = await setup.migrate({ root: again.project, env: { ...process.env, B2A_OPENCODE_PACKAGE: '1' }, now: NOW });
  assert.equal(r.status, 'migrated');
  assert.equal(read(path.join(again.project, 'foreign.txt')), 'not yours\n');
});

test('migration 003 with nothing edited removes the manifest too; without the package plugin it never touches the install, and a later start with it still migrates', async (t) => {
  const { project, base } = copiedInstall(t);
  const plain = await setup.migrate({ root: project, env: { ...process.env, B2A_OPENCODE_PACKAGE: '' }, now: NOW });
  assert.equal(plain.skipped.some((s) => s.name === 'opencode-package-plugin'), true);
  assert.ok(fs.existsSync(path.join(base, 'plugins', 'brief2app.js')), 'fallback users keep their install');
  assert.equal(setup.readSetup(project).version, 3, 'recorded as seen, not as done');
  const status = await setup.status({ root: project, env: { ...process.env, B2A_OPENCODE_PACKAGE: '1' } });
  assert.deepEqual(status.pending.map((p) => p.name), ['opencode-package-plugin']);
  const later = await setup.migrate({ root: project, env: { ...process.env, B2A_OPENCODE_PACKAGE: '1' }, now: NOW + 1 });
  assert.deepEqual([later.status, later.from, later.to], ['migrated', 3, 3]);
  assert.deepEqual(fs.readdirSync(base), [], 'nothing of the install is left');
  assert.equal((await setup.migrate({ root: project, env: { ...process.env, B2A_OPENCODE_PACKAGE: '1' }, now: NOW + 2 })).status, 'up-to-date');
});

test('setup of the package plugin runs the migration: the first start defers (the pointer plugin is loaded), the next registers everything', async (t) => {
  keepEnv(t);
  const { project, base } = copiedInstall(t);
  fs.appendFileSync(path.join(base, 'commands', 'brief2app-status.md'), 'mine\n');
  const lines = stderrLines(t);
  const first = fakeCtx(project);
  await definition().setup(first.ctx);
  assert.equal(first.agents.size, 0, 'the pointer plugin of the install was loaded in this session: no duplicates');
  assert.ok(lines.some((l) => /migrated from v0 to v3/.test(l)), lines.join('\n'));
  assert.ok(!fs.existsSync(path.join(base, 'plugins', 'brief2app.js')));
  assert.ok(fs.existsSync(path.join(base, 'commands', 'brief2app-status.md')), 'the edited command stays');
  lines.length = 0;
  const second = fakeCtx(project, { existing: { commands: { 'brief2app-status': { name: 'brief2app-status', description: 'from the file' } } } });
  await definition().setup(second.ctx);
  assert.equal(second.agents.size, 27);
  assert.equal(second.commands.get('brief2app-status').description, 'from the file', 'the edited file wins over the registration');
  assert.equal(second.commands.size, 7);
  assert.equal(second.hooks.length, 1);
  assert.equal(lines.filter((l) => /file-copy install/.test(l)).length, 1, 'one warning about the edited copy');
});

test('opencode uninstall removes an install the same way the migration does, dry run first; a user-wide one needs --global', (t) => {
  const { project, base } = copiedInstall(t);
  fs.appendFileSync(path.join(base, 'agents', 'qa.md'), 'mine\n');
  const dry = cli(project, ['opencode', 'uninstall', '--project', project, '--dry-run']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual([dry.json.found, dry.json.dryRun, dry.json.kept], [true, true, ['agents/qa.md']]);
  assert.ok(fs.existsSync(path.join(base, 'plugins', 'brief2app.js')));
  const done = cli(project, ['opencode', 'uninstall', '--project', project]);
  assert.equal(done.code, 0, done.stderr);
  assert.ok(done.json.removed.includes('plugins/brief2app.js'));
  assert.match(done.json.next, /edited by hand/);
  assert.deepEqual(fs.readdirSync(base, { recursive: true }).sort(), ['agents', 'agents/qa.md', inst.MANIFEST]);
  const none = cli(project, ['opencode', 'uninstall', '--project', path.join(project, 'nowhere')]);
  assert.equal(none.json.found, false);
  assert.match(none.json.next, /no file-copy install/);
  for (const args of [['opencode', 'uninstall', '--global', '--project', project], ['opencode', 'uninstall', '--self-improve', 'on'], ['opencode', 'remove']]) assert.notEqual(cli(project, args).code, 0, args.join(' '));
});

test('agents status and setup status name the package this code runs from, and whether it runs as the package plugin', (t) => {
  const { project } = copiedInstall(t);
  const manifest = JSON.parse(read(path.join(ROOT, '.claude-plugin', 'plugin.json')));
  const status = cli(project, ['agents', 'status'], { B2A_RUNTIME: 'opencode' });
  assert.deepEqual([status.json.plugin, status.json.package.name, status.json.package.version, status.json.package.root, status.json.package.active], [manifest.version, 'brief2app', manifest.version, ROOT, false]);
  assert.equal(status.json.installs.length, 1, 'the file-copy install is kept current while nothing replaces it');
  const retired = cli(project, ['agents', 'status'], { B2A_RUNTIME: 'opencode', B2A_OPENCODE_PACKAGE: '1' });
  assert.deepEqual([retired.json.installs, retired.json.package.active], [[], true], 'with the package plugin the copies are not refreshed: that would write back what the migration removes');
  const active = cli(project, ['setup', 'status'], { B2A_RUNTIME: 'opencode', B2A_OPENCODE_PACKAGE: '1' });
  assert.deepEqual([active.json.plugin, active.json.package.version, active.json.package.active], [manifest.version, manifest.version, true]);
  assert.deepEqual(active.json.pending.map((p) => p.name), ['opencode-package-plugin']);
});

// ---- the package contract and the Claude Code manifests

test('the package exports resolve to the server entry, whose default export is the plugin definition', async () => {
  const pjson = JSON.parse(read(path.join(ROOT, 'package.json')));
  assert.deepEqual(pjson.exports, { '.': './opencode/server.js', './server': './opencode/server.js', './package.json': './package.json' });
  assert.equal(pjson.type, 'module');
  for (const target of Object.values(pjson.exports)) assert.ok(fs.existsSync(path.join(ROOT, target)), target);
  for (const specifier of ['brief2app', 'brief2app/server']) {
    const mod = await import(specifier);
    assert.equal(mod.default.id, 'brief2app.package', specifier);
    assert.equal(typeof mod.default.setup, 'function', specifier);
  }
  assert.equal(pjson.bin.brief2app, 'bin/brief2app.mjs', 'the CLI entry is unchanged');
  assert.equal((await import('../opencode/plugin.mjs')).default.id, 'brief2app.install', 'the pointer plugin of the file-copy install keeps working under its own id');
});

test('the package plugin id differs from the id a 0.38 pointer plugin declares: opencode refuses two plugins with one id and loads local files first', () => {
  assert.equal(inst.LEGACY_PLUGIN_ID, 'brief2app');
  assert.notEqual(pkg.PACKAGE_PLUGIN_ID, inst.LEGACY_PLUGIN_ID);
  assert.notEqual(pkg.PACKAGE_PLUGIN_ID, op.PLUGIN_ID);
});

/** A 0.38 install's frozen pointer target: a plugin folder whose opencode-plugin.mjs declares the old id `brief2app`. */
function oldPointerTarget(t, id = 'brief2app') {
  const old = tmpProject(t);
  write(path.join(old, 'opencode', 'plugin.mjs'), 'export default {};\n');
  write(path.join(old, 'lib', 'runtime', 'opencode-plugin.mjs'), `export const PLUGIN_ID = '${id}';\nexport const MAX_REPROMPTS = 3;\n`);
  return old;
}

test('pointerPluginId reads the id the pointer target declares, and is null when there is no pointer, no target or no id', (t) => {
  const project = tmpProject(t);
  const base = path.join(project, '.opencode');
  assert.equal(inst.pointerPluginId(base), null, 'no pointer');
  const old = oldPointerTarget(t);
  write(inst.pointerFile(base), `// generated\nexport { default } from "file://${old}/opencode/plugin.mjs";\n`);
  assert.equal(inst.pointerPluginId(base), 'brief2app');
  write(path.join(old, 'lib', 'runtime', 'opencode-plugin.mjs'), "export const PLUGIN_ID = 'brief2app.install';\n");
  assert.equal(inst.pointerPluginId(base), 'brief2app.install');
  write(path.join(old, 'lib', 'runtime', 'opencode-plugin.mjs'), 'export const OTHER = 1;\n');
  assert.equal(inst.pointerPluginId(base), null, 'no id in the target');
  fs.rmSync(path.join(old, 'lib'), { recursive: true });
  assert.equal(inst.pointerPluginId(base), null, 'target gone');
  write(inst.pointerFile(base), 'export default {};\n');
  assert.equal(inst.pointerPluginId(base), null, 'not a re-export of a file URL');
  const quoted = path.join(old, "O'Neil plugin");
  write(path.join(quoted, 'opencode', 'plugin.mjs'), 'export default {};\n');
  write(path.join(quoted, 'lib', 'runtime', 'opencode-plugin.mjs'), "export const PLUGIN_ID = 'brief2app';\n");
  write(inst.pointerFile(base), `export { default } from "${pathToFileURL(path.join(quoted, 'opencode', 'plugin.mjs')).href}";\n`.replace('%27', "'"));
  assert.equal(inst.pointerPluginId(base), 'brief2app', 'an apostrophe inside a double-quoted URL');
  write(inst.pointerFile(base), `export { default } from '${pathToFileURL(path.join(old, 'opencode', 'plugin.mjs')).href}';\n`);
  write(path.join(old, 'lib', 'runtime', 'opencode-plugin.mjs'), "export const PLUGIN_ID = 'brief2app';\n");
  assert.equal(inst.pointerPluginId(base), 'brief2app', 'single quotes');
});

test('setup status reports a 0.38 pointer plugin as an id clash with the exact fix, and not a current install', (t) => {
  const project = tmpProject(t);
  assert.deepEqual(cli(project, ['setup', 'status'], { B2A_RUNTIME: 'opencode' }).json.opencodeInstalls, [], 'no install, nothing reported');
  const old = oldPointerTarget(t);
  write(inst.pointerFile(path.join(project, '.opencode')), inst.pointerText(old));
  const [clash] = cli(project, ['setup', 'status'], { B2A_RUNTIME: 'opencode' }).json.opencodeInstalls;
  assert.equal(clash.clash, true);
  assert.equal(clash.pluginId, 'brief2app');
  assert.equal(clash.fix, `brief2app opencode uninstall --project ${project}`);
  const spaced = path.join(project, 'with space');
  write(inst.pointerFile(path.join(spaced, '.opencode')), inst.pointerText(old));
  assert.equal(cli(spaced, ['setup', 'status'], { B2A_RUNTIME: 'opencode' }).json.opencodeInstalls[0].fix, `brief2app opencode uninstall --project '${spaced}'`, 'a path with a space is one shell word');
  assert.match(clash.note, /Duplicate plugin ID/);
  write(path.join(old, 'lib', 'runtime', 'opencode-plugin.mjs'), "export const PLUGIN_ID = 'brief2app.install';\n");
  const [fine] = cli(project, ['setup', 'status'], { B2A_RUNTIME: 'opencode' }).json.opencodeInstalls;
  assert.deepEqual([fine.clash, fine.pluginId, fine.fix], [false, 'brief2app.install', `brief2app opencode uninstall --project ${project}`], 'no clash, but without a manifest the pointer is still the install\'s: the same command removes it');
  assert.deepEqual(cli(project, ['setup', 'status'], { B2A_RUNTIME: 'claude-code' }).json.opencodeInstalls.length, 1, 'both hosts are asked, whichever CLI runs the command');
});

test('the package version is the plugin version, real (not 0.0.0-private), and release-please bumps every file that carries it', () => {
  const pjson = JSON.parse(read(path.join(ROOT, 'package.json')));
  const lock = JSON.parse(read(path.join(ROOT, 'package-lock.json')));
  assert.match(pjson.version, /^\d+\.\d+\.\d+$/);
  assert.equal(pjson.private, true, 'still never published to npm by accident');
  assert.deepEqual([lock.version, lock.packages[''].version], [pjson.version, pjson.version]);
  const config = JSON.parse(read(path.join(ROOT, 'release-please-config.json')));
  const extra = config.packages['.']['extra-files'].map((f) => `${f.path} ${f.jsonpath}`);
  for (const want of ['.claude-plugin/plugin.json $.version', 'package.json $.version', 'package-lock.json $.version', "package-lock.json $.packages[''].version"]) assert.ok(extra.includes(want), want);
  assert.deepEqual([config['release-type'], config['include-component-in-tag'], config['tag-separator']], ['simple', true, '--'], 'tags stay brief2app--v<version>');
  assert.equal(JSON.parse(read(path.join(ROOT, '.release-please-manifest.json')))['.'], JSON.parse(read(path.join(ROOT, '.claude-plugin', 'plugin.json'))).version);
});

test('the Claude Code manifest and marketplace are unchanged in shape: what claude plugin validate and install read', () => {
  const manifest = JSON.parse(read(path.join(ROOT, '.claude-plugin', 'plugin.json')));
  assert.deepEqual(Object.keys(manifest), ['name', 'displayName', 'version', 'description', 'author', 'repository', 'homepage', 'license', 'keywords', 'engines', 'userConfig']);
  assert.deepEqual([manifest.name, manifest.author, manifest.engines, manifest.license], ['brief2app', { name: 'FlashSprint Solutions' }, { 'claude-code': '>=2.1.323' }, 'Apache-2.0']);
  assert.deepEqual(Object.keys(manifest.userConfig), ['orgConfigPath', 'selfImprove']);
  assert.deepEqual(manifest.userConfig.selfImprove.options, ['off', 'local', 'on']);
  assert.equal(manifest.userConfig.selfImprove.default, 'on');
  for (const key of ['hooks', 'skills', 'agents', 'commands', 'mcpServers', 'exports', 'main']) assert.equal(manifest[key], undefined, `plugin.json does not name ${key}: Claude Code finds hooks/, skills/ and agents/ by convention`);
  const market = JSON.parse(read(path.join(ROOT, '.claude-plugin', 'marketplace.json')));
  assert.deepEqual(Object.keys(market), ['name', 'owner', 'description', 'plugins']);
  assert.equal(market.name, 'brief2app');
  assert.deepEqual(market.plugins.map((p) => [p.name, p.source, 'version' in p]), [['brief2app', './', false]]);
  const hooks = JSON.parse(read(path.join(ROOT, 'hooks', 'hooks.json')));
  assert.deepEqual(Object.keys(hooks.hooks).sort(), ['PreToolUse', 'SessionStart', 'Stop', 'SubagentStop']);
  for (const dir of ['agents', 'skills', 'hooks']) assert.ok(fs.existsSync(path.join(ROOT, dir)), dir);
  const pjson = JSON.parse(read(path.join(ROOT, 'package.json')));
  assert.equal(pjson.name, manifest.name, 'one name for the Claude plugin and the opencode package');
});

const GENERATED = 'plugins/brief2app.js';

test('uninstall without a manifest removes a pointer that is exactly the generated one, dry run first, and nothing else', (t) => {
  const { project, base } = copiedInstall(t);
  fs.rmSync(path.join(base, inst.MANIFEST));
  const before = fs.readdirSync(base, { recursive: true }).sort();
  const dry = cli(project, ['opencode', 'uninstall', '--project', project, '--dry-run']);
  assert.deepEqual([dry.json.found, dry.json.manifest, dry.json.removed, dry.json.kept], [true, false, [GENERATED], []]);
  assert.ok(fs.existsSync(inst.pointerFile(base)), 'a dry run removes nothing');
  const done = cli(project, ['opencode', 'uninstall', '--project', project]);
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual([done.json.removed, done.json.kept], [[GENERATED], []]);
  assert.match(done.json.next, /manifest .* is missing/);
  assert.match(done.json.next, /delete the ones you no longer want by hand/);
  assert.deepEqual(fs.readdirSync(base, { recursive: true }).sort(), before.filter((f) => f !== 'plugins' && f !== GENERATED), 'the pointer and its emptied folder go; the agents, skills and commands stay');
  assert.equal(cli(project, ['opencode', 'uninstall', '--project', project]).json.found, false, 'a second run finds no install');
});

test('uninstall without a manifest keeps a pointer that is not exactly the generated one, and the result says to delete it by hand', (t) => {
  const old = oldPointerTarget(t);
  const generated = inst.pointerText(old);
  const variants = {
    'no header': generated.split('\n')[1] + '\n',
    'another header': generated.replace('generated by brief2app opencode install: edits are overwritten', 'mine'),
    'an extra line': `${generated}console.log('mine');\n`,
    'another export': generated.replace('{ default }', '{ other }'),
    'not a plugin entry': generated.replace('opencode/plugin.mjs', 'opencode/other.mjs'),
    'a relative target': generated.replace(/"file:[^"]+"/, '"./plugin.mjs"'),
    'a trailing space': generated.replace(';\n', '; \n'),
    'crlf': generated.replace(/\n/g, '\r\n'),
  };
  for (const [name, text] of Object.entries(variants)) {
    const project = tmpProject(t);
    const base = path.join(project, '.opencode');
    write(inst.pointerFile(base), text);
    assert.equal(inst.isGeneratedPointer(text), false, name);
    const r = cli(project, ['opencode', 'uninstall', '--project', project]);
    assert.deepEqual([r.json.found, r.json.removed, r.json.kept], [true, [], [GENERATED]], name);
    assert.match(r.json.next, /not exactly what brief2app generates, so it stays; delete .*brief2app\.js yourself/, name);
    assert.equal(fs.readFileSync(inst.pointerFile(base), 'utf8'), text, `${name}: the file is untouched`);
  }
  assert.equal(inst.isGeneratedPointer(generated), true);
});

test('uninstall without a manifest never follows a pointer link out of the install', (t) => {
  const project = tmpProject(t);
  const base = path.join(project, '.opencode');
  const outside = path.join(project, 'elsewhere');
  write(path.join(outside, 'brief2app.js'), inst.pointerText(oldPointerTarget(t)));
  fs.mkdirSync(base, { recursive: true });
  fs.symlinkSync(outside, path.join(base, 'plugins'));
  assert.equal(inst.uninstall(base).found, false);
  assert.ok(fs.existsSync(path.join(outside, 'brief2app.js')));
});

test('setup status without a manifest: a generated pointer has the uninstall command as its fix, an edited one the file to delete by hand', (t) => {
  const old = oldPointerTarget(t, 'brief2app.install');
  const project = tmpProject(t);
  write(inst.pointerFile(path.join(project, '.opencode')), inst.pointerText(old));
  const [generated] = cli(project, ['setup', 'status'], { B2A_RUNTIME: 'opencode' }).json.opencodeInstalls;
  assert.deepEqual([generated.pointer, generated.manifest, generated.clash, generated.fix, generated.manual], [true, false, false, `brief2app opencode uninstall --project ${project}`, undefined]);
  assert.match(generated.note, /manifest .* is gone/);
  assert.match(generated.note, /run the fix command/);
  assert.match(generated.note, /Delete those copies by hand/);
  write(inst.pointerFile(path.join(project, '.opencode')), `export { default } from "file://${old}/opencode/plugin.mjs";\n`);
  const [edited] = cli(project, ['setup', 'status'], { B2A_RUNTIME: 'opencode' }).json.opencodeInstalls;
  assert.equal(edited.fix, undefined, 'no command that would not remove it');
  assert.match(edited.manual, new RegExp(`delete ${inst.pointerFile(path.join(project, '.opencode')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} by hand`));
  assert.match(edited.manual, /the install manifest .* is gone/);
});

test('setup status of a 0.38 clash with an edited pointer gives the manual step, not a command that keeps the file', (t) => {
  const old = oldPointerTarget(t);
  const project = tmpProject(t);
  write(inst.pointerFile(path.join(project, '.opencode')), `export { default } from "file://${old}/opencode/plugin.mjs";\n`);
  const [clash] = cli(project, ['setup', 'status'], { B2A_RUNTIME: 'opencode' }).json.opencodeInstalls;
  assert.equal(clash.clash, true);
  assert.equal(clash.fix, undefined);
  assert.match(clash.manual, /by hand/);
  assert.match(clash.note, /Duplicate plugin ID/);
  assert.match(clash.note, /cannot remove it without/);
});

test('copiedWarning names the manifest-less pointer and how uninstall treats it', (t) => {
  const { project, base } = copiedInstall(t);
  fs.rmSync(path.join(base, inst.MANIFEST));
  const found = pkg.copiedInstalls({ directory: project, env: { XDG_CONFIG_HOME: path.join(project, 'no-global') } });
  assert.deepEqual(found.map((c) => [c.scope, c.pointer, c.manifest]), [['project', true, false]]);
  const line = pkg.copiedWarning(found, { deferred: true });
  assert.match(line, /has no install manifest/);
  assert.match(line, /exactly the generated one/);
  const withManifest = pkg.copiedWarning([{ ...found[0], manifest: true }], { deferred: true });
  assert.doesNotMatch(withManifest, /no install manifest/);
});
