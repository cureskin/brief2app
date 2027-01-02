// Companion plugins (ADR-031): detection by the Claude adapter, the org-config key and init-run's non-blocking warnings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { RUNTIMES } from '../lib/hosts/index.mjs';
import * as claude from '../lib/hosts/claude-code/adapter.mjs';
import * as neutral from '../lib/hosts/neutral/adapter.mjs';
import { companionWarnings, companionStatus, COMPANION_INSTALL, detectCompanions, installCommands, matcherProblem, requiredCompanionsProblem, DEVELOPER_MATCHER, SUPERPOWERS_SKILLS } from '../lib/core/setup/companions.mjs';
import { companionsInstalled, configuredPlugins, pluginNameOf } from '../lib/hosts/opencode/config.mjs';
import { resolveConfig, validateLayer } from '../lib/core/config/resolve.mjs';
import { tmpProject, cli, FIX, ROOT, write } from './helpers.mjs';

function configDir(t, plugins) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-cc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (plugins) write(path.join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: Object.fromEntries(plugins.map((p) => [p, []])) }));
  return dir;
}

test('the Claude adapter reports installed companion plugins as capabilities; a bad file means none', (t) => {
  const none = configDir(t);
  assert.deepEqual([...claude.installedPlugins({ CLAUDE_CONFIG_DIR: none })], []);
  const dir = configDir(t, ['ponytail@ponytail', 'superpowers@claude-plugins-official', 'brief2app@brief2app']);
  const caps = claude.create({ CLAUDE_CONFIG_DIR: dir }).capabilities;
  assert.deepEqual([caps.has('ponytail'), caps.has('superpowers'), caps.has('claudeSecurity')], [true, true, false]);
  assert.deepEqual(claude.create({ CLAUDE_CONFIG_DIR: dir }).companionsInstalled(), { ponytail: true, superpowers: true });
  assert.deepEqual(claude.create({ CLAUDE_CONFIG_DIR: none }).companionsInstalled(), { ponytail: false, superpowers: false });
  assert.equal(neutral.create({}).companionsInstalled, undefined, 'no CLI: nothing to ask');
  write(path.join(dir, 'plugins', 'installed_plugins.json'), '{ not json');
  assert.equal(claude.create({ CLAUDE_CONFIG_DIR: dir }).capabilities.has('ponytail'), false);
  assert.equal(neutral.create({}).capabilities.has('ponytail'), false);
});

test('the recommended matcher scopes ponytail to the developer agent types only, as ponytail tests it', () => {
  assert.equal(matcherProblem(DEVELOPER_MATCHER), null);
  const re = new RegExp(DEVELOPER_MATCHER, 'i');
  for (const t of ['brief2app:delivery:developer', 'releasebook-developer', 'releasebook-ui-developer', 'Shop-API-Developer']) assert.ok(re.test(t), t);
  for (const t of ['brief2app:delivery:devops-release', 'brief2app:review:code-reviewer', 'brief2app:delivery:integrator', 'brief2app:leadership:delivery-manager', 'general-purpose']) assert.ok(!re.test(t), t);
  assert.match(matcherProblem(undefined), /not set.*every subagent/);
  assert.match(matcherProblem('(['), /not a valid regex/);
  assert.match(matcherProblem('-developer$'), /does not match the developer agent type brief2app:delivery:developer/);
  assert.match(matcherProblem('developer|reviewer'), /also matches brief2app:review:code-reviewer/);
});

test('companionWarnings in Claude Code: missing plugins, an unscoped ponytail, and off silences each', (t) => {
  const claudeRt = (plugins) => claude.create({ CLAUDE_CONFIG_DIR: configDir(t, plugins) });
  assert.deepEqual(companionWarnings({}, neutral.create({}), {}), []);
  assert.deepEqual(companionWarnings(), []);
  const missing = companionWarnings({}, claudeRt([]), {});
  assert.equal(missing.length, 2);
  assert.match(missing[0], /ponytail is not installed .*\/plugin marketplace add DietrichGebert\/ponytail.*\/plugin install ponytail@ponytail.*companions\.ponytail: off/);
  assert.match(missing[1], /superpowers is not installed .*\/plugin install superpowers@claude-plugins-official/);
  for (const s of SUPERPOWERS_SKILLS) assert.ok(missing[1].includes(s), s);
  assert.deepEqual(companionWarnings({ companions: { ponytail: 'off', superpowers: 'off' } }, claudeRt([]), {}), []);
  const both = claudeRt(['ponytail@ponytail', 'superpowers@claude-plugins-official']);
  assert.deepEqual(companionWarnings({}, both, { PONYTAIL_SUBAGENT_MATCHER: DEVELOPER_MATCHER }), []);
  const unscoped = companionWarnings({}, both, {});
  assert.deepEqual([unscoped.length, /PONYTAIL_SUBAGENT_MATCHER is not set/.test(unscoped[0])], [1, true]);
  assert.deepEqual(companionWarnings({ companions: { ponytail: 'off' } }, both, {}), []);
});

test('org config: companions accepts recommend|off, defaults to recommend, rejects other keys and values', async (t) => {
  const dir = tmpProject(t);
  const eff = await resolveConfig({ projectRoot: dir });
  assert.deepEqual(eff.config.companions, { ponytail: 'recommend', superpowers: 'recommend' });
  const layer = (companions) => validateLayer({ schemaVersion: 1, companions }, 'org.yaml');
  assert.deepEqual(layer({ ponytail: 'off', superpowers: 'recommend' }).companions, { ponytail: 'off', superpowers: 'recommend' });
  assert.throws(() => layer({ ponytail: 'required' }), /companions/);
  assert.throws(() => layer({ other: 'recommend' }), /companions|additional/);
});

test('init-run lists the companion warnings without blocking the run', (t) => {
  const root = tmpProject(t);
  const r = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')], { CLAUDE_CONFIG_DIR: configDir(t, []), PONYTAIL_SUBAGENT_MATCHER: '' });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.json.warnings.some((w) => /companion plugin ponytail is not installed/.test(w)), JSON.stringify(r.json.warnings));
  assert.ok(r.json.warnings.some((w) => /companion plugin superpowers is not installed/.test(w)));
});

test('the developer base profile names only the three superpowers skills and forbids the overlapping flows', () => {
  const text = fs.readFileSync(path.join(ROOT, 'agents', 'delivery', 'developer.md'), 'utf8');
  for (const s of SUPERPOWERS_SKILLS) assert.ok(text.includes(`superpowers:${s}`), s);
  for (const s of ['brainstorming', 'writing-plans', 'executing-plans', 'subagent-driven-development', '/ponytail-task-to-pr', '/ponytail-review', '/ponytail-audit']) assert.ok(text.includes(s), s);
});

const claudeRt = (caps) => ({ id: 'claude-code', capabilities: new Set(caps), companionsInstalled: () => ({ ponytail: caps.includes('ponytail'), superpowers: caps.includes('superpowers') }) });

/** A temp opencode world: HOME, XDG_CONFIG_HOME and a project folder, with the given `plugins` in the global config, and the env that points opencode at them. */
function opencodeWorld(t, { global, project, files = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-oc-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'app');
  fs.mkdirSync(dir, { recursive: true });
  if (global !== undefined) write(path.join(home, '.config', 'opencode', 'opencode.jsonc'), typeof global === 'string' ? global : JSON.stringify({ plugins: global }));
  if (project !== undefined) write(path.join(dir, 'opencode.jsonc'), typeof project === 'string' ? project : JSON.stringify({ plugins: project }));
  for (const [rel, text] of Object.entries(files)) write(path.join(dir, rel), text);
  return { dir, env: { HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), B2A_RUNTIME: 'opencode' } };
}
const opencodeRt = (world) => RUNTIMES.opencode(world.env);

test('companionStatus: the onboarding preflight lists missing recommended plugins with their install commands', () => {
  const none = companionStatus({}, claudeRt([]), {});
  assert.deepEqual(none.missing, ['ponytail', 'superpowers']);
  assert.deepEqual(none.plugins.map((p) => [p.name, p.mode, p.installed]), [['ponytail', 'recommend', false], ['superpowers', 'recommend', false]]);
  assert.deepEqual(none.plugins[0].install, [...COMPANION_INSTALL.ponytail['claude-code']]);
  assert.deepEqual(none.plugins[0].install, ['/plugin marketplace add DietrichGebert/ponytail', '/plugin install ponytail@ponytail'], 'the Claude Code commands are unchanged');
  assert.deepEqual(none.plugins[1].install, ['/plugin install superpowers@claude-plugins-official']);
  assert.deepEqual([none.unknown, none.required], [[], []]);
  const off = companionStatus({ companions: { ponytail: 'off' } }, claudeRt(['superpowers']), {});
  assert.deepEqual(off.missing, []);
  const both = companionStatus({}, claudeRt(['ponytail', 'superpowers']), {});
  assert.deepEqual(both.missing, []);
  assert.match(both.plugins[0].matcher.problem, /not set/);
  assert.equal(both.plugins[0].matcher.set, DEVELOPER_MATCHER);
  assert.equal(companionStatus({}, claudeRt(['ponytail']), { PONYTAIL_SUBAGENT_MATCHER: DEVELOPER_MATCHER }).plugins[0].matcher, undefined);
});

test('companionStatus without a CLI: unknown is reported, never installed, never missing, and has every runtime\'s install steps', () => {
  const r = companionStatus({}, { id: 'neutral', capabilities: new Set() }, {});
  assert.deepEqual([r.missing, r.unknown, r.required, r.plugins[0].installed], [[], ['ponytail', 'superpowers'], [], null]);
  assert.deepEqual(companionStatus({ companions: { ponytail: 'off' } }, { id: 'neutral', capabilities: new Set() }, {}).unknown, ['superpowers'], 'an off companion is not asked about');
  assert.deepEqual(installCommands('ponytail', 'neutral'), ['Claude Code: /plugin marketplace add DietrichGebert/ponytail', 'Claude Code: /plugin install ponytail@ponytail', 'opencode: opencode plugin add @dietrichgebert/ponytail']);
  assert.deepEqual(installCommands('ponytail', 'opencode'), ['opencode plugin add @dietrichgebert/ponytail']);
  assert.match(installCommands('superpowers', 'opencode')[0], /superpowers@git\+https:\/\/github\.com\/obra\/superpowers\.git.*opencode 2\.0\.4/);
});

test('opencode: companions are detected from the global config, the project config and plugin files; nothing found is missing, not installed', (t) => {
  const none = opencodeWorld(t, { global: [{ package: 'github:flashsprintsolutions/brief2app#main' }] });
  assert.deepEqual(detectCompanions(opencodeRt(none), { directory: none.dir }), { ponytail: false, superpowers: false });
  const noConfig = opencodeWorld(t);
  assert.deepEqual(detectCompanions(opencodeRt(noConfig), { directory: noConfig.dir }), { ponytail: false, superpowers: false }, 'no config file at all: nothing installed');
  const global = opencodeWorld(t, { global: ['@dietrichgebert/ponytail', { package: 'superpowers@git+https://github.com/obra/superpowers.git' }] });
  assert.deepEqual(detectCompanions(opencodeRt(global), { directory: global.dir }), { ponytail: true, superpowers: true });
  const project = opencodeWorld(t, { project: '// project config\n{ "plugins": [["github:DietrichGebert/ponytail#main", { "x": 1 }], ], /* trailing */ }' });
  assert.deepEqual(detectCompanions(opencodeRt(project), { directory: project.dir }), { ponytail: true, superpowers: false });
  const files = opencodeWorld(t, { files: { '.opencode/plugins/superpowers/index.js': 'export default {}', '.opencode/plugins/superpowers/package.json': '{ "name": "superpowers" }' } });
  assert.deepEqual(detectCompanions(opencodeRt(files), { directory: files.dir }), { ponytail: false, superpowers: true });
  const status = companionStatus({}, opencodeRt(none), {}, none.dir);
  assert.deepEqual([status.missing, status.plugins[0].install], [['ponytail', 'superpowers'], ['opencode plugin add @dietrichgebert/ponytail']]);
});

test('opencode: a config file that cannot be parsed makes what is not found elsewhere unknown, and unknown is not installed', (t) => {
  const w = opencodeWorld(t, { global: ['@dietrichgebert/ponytail'], project: '{ not json' });
  assert.deepEqual(detectCompanions(opencodeRt(w), { directory: w.dir }), { ponytail: true, superpowers: null });
  const status = companionStatus({}, opencodeRt(w), {}, w.dir);
  assert.deepEqual([status.missing, status.unknown, status.required], [[], ['superpowers'], []]);
  const req = companionStatus({ companions: { superpowers: 'require' } }, opencodeRt(w), {}, w.dir);
  assert.deepEqual(req.required, ['superpowers'], 'unknown counts as missing under require');
  assert.deepEqual(configuredPlugins({ directory: w.dir, env: w.env }).unreadable, [path.join(w.dir, 'opencode.jsonc')]);
});

test('opencode config reading keeps only the plugin list: a provider key never leaves the file', (t) => {
  const w = opencodeWorld(t, { global: '{ "provider": { "x": { "options": { "apiKey": "sk-secret-value" } } }, "plugins": ["@dietrichgebert/ponytail"] }' });
  const found = configuredPlugins({ directory: w.dir, env: w.env });
  assert.ok(!JSON.stringify(found).includes('sk-secret-value'));
  assert.deepEqual(found.specs, ['@dietrichgebert/ponytail']);
  assert.deepEqual(companionsInstalled({ directory: w.dir, env: w.env }), { ponytail: true, superpowers: false });
});

test('requiredCompanionsProblem: names each missing or unknown required plugin with this runtime\'s install steps and the restart hint; recommend and off never refuse', (t) => {
  const req = { companions: { ponytail: 'require', superpowers: 'require' } };
  const cc = requiredCompanionsProblem(req, claudeRt(['superpowers']), {});
  assert.match(cc, /ponytail is not installed\. Install it once: \/plugin marketplace add DietrichGebert\/ponytail ; \/plugin install ponytail@ponytail/);
  assert.doesNotMatch(cc, /superpowers is not installed/);
  assert.match(cc, /start a new Claude Code session/);
  assert.equal(requiredCompanionsProblem(req, claudeRt(['ponytail', 'superpowers']), {}), null, 'present: nothing to refuse');
  const w = opencodeWorld(t, { global: [] });
  const oc = requiredCompanionsProblem(req, opencodeRt(w), {}, w.dir);
  assert.match(oc, /ponytail is not installed\. Install it once: opencode plugin add @dietrichgebert\/ponytail/);
  assert.match(oc, /superpowers is not installed\. Install it once: add "superpowers@git\+https:\/\/github\.com\/obra\/superpowers\.git"/);
  assert.match(oc, /restart opencode/);
  assert.doesNotMatch(oc, /\/plugin install/);
  const unknown = requiredCompanionsProblem(req, { id: 'neutral', capabilities: new Set() }, {});
  assert.match(unknown, /ponytail could not be detected in this runtime, so it counts as missing/);
  assert.match(unknown, /Claude Code: .*opencode: /s);
  assert.equal(requiredCompanionsProblem({}, claudeRt([]), {}), null, 'recommend (the default) never refuses');
  assert.equal(requiredCompanionsProblem({ companions: { ponytail: 'off', superpowers: 'off' } }, claudeRt([]), {}), null);
  assert.equal(requiredCompanionsProblem({ companions: { ponytail: 'require', superpowers: 'off' } }, claudeRt(['ponytail']), {}), null);
  assert.equal(requiredCompanionsProblem(undefined, claudeRt([])), null);
});

test('companionWarnings: opencode warns about missing companions with opencode\'s steps, says unknown when it cannot tell, and stays silent for a runtime with no CLI', (t) => {
  const w = opencodeWorld(t, { global: [] });
  const missing = companionWarnings({}, opencodeRt(w), {}, w.dir);
  assert.equal(missing.length, 2);
  assert.match(missing[0], /ponytail is not installed in opencode .*"opencode plugin add @dietrichgebert\/ponytail".*restart opencode/);
  assert.doesNotMatch(missing[0], /PONYTAIL_SUBAGENT_MATCHER|\/plugin install/);
  assert.match(missing[1], /superpowers is not installed in opencode .*superpowers@git\+https:\/\/github\.com\/obra\/superpowers\.git/);
  assert.deepEqual(companionWarnings({ companions: { ponytail: 'off', superpowers: 'off' } }, opencodeRt(w), {}, w.dir), []);
  const present = opencodeWorld(t, { global: ['@dietrichgebert/ponytail', 'superpowers@git+https://github.com/obra/superpowers.git'] });
  assert.deepEqual(companionWarnings({}, opencodeRt(present), {}, present.dir), [], 'no matcher check outside Claude Code');
  const broken = opencodeWorld(t, { global: '{ nope' });
  const unknown = companionWarnings({}, opencodeRt(broken), {}, broken.dir);
  assert.equal(unknown.length, 2);
  assert.match(unknown[0], /could not tell whether companion plugin ponytail is installed in opencode.*not counted as installed/);
  assert.deepEqual(companionWarnings({}, { id: 'neutral', capabilities: new Set() }, {}), []);
  assert.match(companionWarnings({ companions: { ponytail: 'require' } }, claudeRt([]), {})[0], /ponytail is not installed \(required: it cuts developer tokens\)/);
});

test('org config: companions accepts require, and an org file without it stays valid', () => {
  assert.deepEqual(validateLayer({ schemaVersion: 1, companions: { ponytail: 'require', superpowers: 'require' } }, 'org.yaml').companions, { ponytail: 'require', superpowers: 'require' });
  assert.equal(validateLayer({ schemaVersion: 1 }, 'org.yaml').schemaVersion, 1);
  assert.throws(() => validateLayer({ schemaVersion: 1, companions: { ponytail: 'always' } }, 'org.yaml'), /companions/);
});

const REQUIRE_ORG = 'schemaVersion: 1\ncompanions: { ponytail: require, superpowers: require }\n';

test('init-run refuses while a required companion is missing, in Claude Code and in opencode, and starts once they are installed', (t) => {
  const root = tmpProject(t);
  const org = path.join(root, 'org.yaml');
  write(org, REQUIRE_ORG);
  const brief = path.join(FIX, 'brief.md');
  const cc = configDir(t, ['superpowers@claude-plugins-official']);
  const claudeRun = (dir) => cli(root, ['init-run', '--brief', brief, '--org-config', org], { CLAUDE_CONFIG_DIR: dir, PONYTAIL_SUBAGENT_MATCHER: DEVELOPER_MATCHER });
  const refused = claudeRun(cc);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, /no new run: the org config requires these companion plugins/);
  assert.match(refused.stderr, /ponytail is not installed\. Install it once: \/plugin marketplace add DietrichGebert\/ponytail/);
  assert.doesNotMatch(refused.stderr, /superpowers is not installed/);
  assert.ok(!fs.existsSync(path.join(root, '.brief2app', 'runs')) || fs.readdirSync(path.join(root, '.brief2app', 'runs')).length === 0, 'no run was created');
  assert.equal(claudeRun(configDir(t, ['ponytail@ponytail', 'superpowers@claude-plugins-official'])).code, 0);

  const root2 = tmpProject(t);
  const w = opencodeWorld(t, { global: ['@dietrichgebert/ponytail'] });
  const ocRun = (extra) => cli(root2, ['init-run', '--brief', brief, '--org-config', org], { ...w.env, ...extra });
  const ocRefused = ocRun({});
  assert.notEqual(ocRefused.code, 0);
  assert.match(ocRefused.stderr, /superpowers is not installed\. Install it once: add "superpowers@git\+https/);
  assert.match(ocRefused.stderr, /restart opencode/);
  assert.doesNotMatch(ocRefused.stderr, /ponytail is not installed/);
  write(path.join(w.env.XDG_CONFIG_HOME, 'opencode', 'opencode.jsonc'), JSON.stringify({ plugins: ['@dietrichgebert/ponytail', 'superpowers@git+https://github.com/obra/superpowers.git'] }));
  assert.equal(ocRun({}).code, 0);
});

test('resume refuses while a required companion is missing and continues once installed', (t) => {
  const root = tmpProject(t);
  const org = path.join(root, 'org.yaml');
  write(org, REQUIRE_ORG);
  const w = opencodeWorld(t, { global: ['@dietrichgebert/ponytail', 'superpowers@git+https://github.com/obra/superpowers.git'] });
  const started = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md'), '--org-config', org], w.env);
  assert.equal(started.code, 0, started.stderr);
  fs.rmSync(path.join(w.env.XDG_CONFIG_HOME, 'opencode', 'opencode.jsonc'));
  const refused = cli(root, ['resume', started.json.runId], w.env);
  assert.notEqual(refused.code, 0);
  assert.match(refused.stderr, new RegExp(`run ${started.json.runId} cannot continue: the org config requires these companion plugins`));
  assert.match(refused.stderr, /opencode plugin add @dietrichgebert\/ponytail/);
  write(path.join(w.env.XDG_CONFIG_HOME, 'opencode', 'opencode.jsonc'), JSON.stringify({ plugins: ['@dietrichgebert/ponytail', 'superpowers@git+https://github.com/obra/superpowers.git'] }));
  assert.equal(cli(root, ['resume', started.json.runId, '--force-unlock'], w.env).code, 0);
});

test('onboard preflight and init: required companions block with the install steps; recommend lists missing and unknown ones, never "nothing to install" while unknown', (t) => {
  const root = tmpProject(t);
  const org = path.join(root, 'org.yaml');
  write(org, REQUIRE_ORG);
  const w = opencodeWorld(t, { global: [] });
  const blocked = cli(root, ['onboard', 'preflight', '--org-config', org], w.env);
  assert.equal(blocked.code, 1);
  assert.equal(blocked.json.blocked, true);
  assert.deepEqual(blocked.json.requiredCompanions, ['ponytail', 'superpowers']);
  assert.deepEqual(blocked.json.missingCompanions, ['ponytail', 'superpowers']);
  assert.match(blocked.json.blockedReason, /opencode plugin add @dietrichgebert\/ponytail/);
  assert.match(blocked.json.note, /^stop:/);
  assert.deepEqual(blocked.json.companions.map((c) => c.installed), [false, false]);
  const init = cli(root, ['onboard', 'init', '--project', 'shop', '--repos', 'api', '--org-config', org], w.env);
  assert.notEqual(init.code, 0);
  assert.match(init.stderr, /onboarding shop cannot start: the org config requires these companion plugins/);

  assert.equal(cli(root, ['onboard', 'preflight'], w.env).json.blocked, true, 'init remembered the org config, so the next command needs no flag');
  const fresh = tmpProject(t);
  const recommend = cli(fresh, ['onboard', 'preflight'], w.env);
  assert.equal(recommend.code, 0);
  assert.deepEqual([recommend.json.missingCompanions, recommend.json.unknownCompanions, recommend.json.blocked], [['ponytail', 'superpowers'], [], undefined]);
  assert.match(recommend.json.note, /install the missing companion plugins/);
  assert.match(recommend.json.companions[0].install[0], /^opencode plugin add/);

  const broken = opencodeWorld(t, { global: '{ nope' });
  const unknown = cli(fresh, ['onboard', 'preflight'], broken.env);
  assert.deepEqual([unknown.json.missingCompanions, unknown.json.unknownCompanions, unknown.json.companions.map((c) => c.installed)], [[], ['ponytail', 'superpowers'], [null, null]]);
  assert.match(unknown.json.note, /could not tell whether ponytail and superpowers are installed.*never say it is installed/);
  assert.doesNotMatch(unknown.json.note, /nothing to install/);

  const present = opencodeWorld(t, { global: ['@dietrichgebert/ponytail', 'superpowers@git+https://github.com/obra/superpowers.git'] });
  const ok = cli(fresh, ['onboard', 'preflight', '--org-config', org], present.env);
  assert.equal(ok.code, 0);
  assert.equal(ok.json.note, 'nothing to install first');
});

test('opencode plugin folders follow the loader: .js and .ts files, plugin folders and links to them; a disabled file, a stray file and a project-root plugins folder do not count', (t) => {
  const w = opencodeWorld(t, { files: {
    '.opencode/plugins/ponytail.js.disabled': 'x', '.opencode/plugins/notes.txt': 'x', '.opencode/plugins/superpowers/index.js': 'x', '.opencode/plugins/superpowers/package.json': '{ "name": "superpowers" }',
    'plugins/ponytail.js': 'x',
  } });
  const found = () => companionsInstalled({ directory: w.dir, env: w.env });
  assert.deepEqual(found(), { ponytail: false, superpowers: true }, 'a folder counts, a .disabled file and a root plugins folder do not');
  write(path.join(w.dir, '.opencode', 'plugins', 'target.ts'), 'x');
  fs.symlinkSync(path.join(w.dir, '.opencode', 'plugins', 'target.ts'), path.join(w.dir, '.opencode', 'plugins', 'ponytail.ts'));
  assert.equal(found().ponytail, null, 'a link to a .ts file named ponytail is ambiguous: nothing says it is ponytail');
  fs.rmSync(path.join(w.dir, '.opencode', 'plugins', 'ponytail.ts'));
  fs.symlinkSync(path.join(w.dir, 'missing.js'), path.join(w.dir, '.opencode', 'plugins', 'ponytail.js'));
  assert.equal(found().ponytail, false, 'a broken link is skipped alone, the rest still lists');
  assert.equal(found().superpowers, true);
});

test('a local plugin is the plugin its package.json names, never the plugin its path or file name suggests', (t) => {
  const stray = opencodeWorld(t, { global: ['file:///home/ponytail/index.js'] });
  assert.deepEqual(companionsInstalled({ directory: stray.dir, env: stray.env }), { ponytail: null, superpowers: false }, 'the issue case: a path with a ponytail folder is not ponytail, it is unknown');
  assert.equal(detectCompanions(opencodeRt(stray), { directory: stray.dir }).ponytail, null, 'so it never satisfies companions.ponytail: require');
  const other = opencodeWorld(t, { files: { 'tools/ponytail/index.js': 'x', 'tools/ponytail/package.json': '{ "name": "@acme/unrelated" }' } });
  other.setPlugins = (list) => write(path.join(other.dir, 'opencode.jsonc'), JSON.stringify({ plugins: list }));
  other.setPlugins([pathToFileURL(path.join(other.dir, 'tools', 'ponytail', 'index.js')).href]);
  assert.deepEqual(companionsInstalled({ directory: other.dir, env: other.env }), { ponytail: false, superpowers: false }, 'a package.json that names another plugin settles it: not ponytail');
  const bare = opencodeWorld(t, { files: { 'tools/ponytail/index.js': 'x' } });
  write(path.join(bare.dir, 'opencode.jsonc'), JSON.stringify({ plugins: [pathToFileURL(path.join(bare.dir, 'tools', 'ponytail', 'index.js')).href, './tools/superpowers'] }));
  fs.mkdirSync(path.join(bare.dir, 'tools', 'superpowers'));
  assert.deepEqual(companionsInstalled({ directory: bare.dir, env: bare.env }), { ponytail: null, superpowers: null }, 'named like a companion, nothing confirms it: unknown');
  write(path.join(bare.dir, 'tools', 'ponytail', 'package.json'), '{ "name": "@dietrichgebert/ponytail" }');
  assert.deepEqual(companionsInstalled({ directory: bare.dir, env: bare.env }), { ponytail: true, superpowers: null }, 'its package.json confirms it');
  write(path.join(bare.dir, 'tools', 'superpowers', 'package.json'), '{ not json');
  assert.equal(companionsInstalled({ directory: bare.dir, env: bare.env }).superpowers, null, 'a package.json that cannot be read stays unknown');
  write(path.join(bare.dir, 'tools', 'superpowers', 'package.json'), '{ "name": "superpowers" }');
  assert.equal(companionsInstalled({ directory: bare.dir, env: bare.env }).superpowers, true, 'a relative entry is read from the config file folder');
  const dist = opencodeWorld(t, { files: { 'vendor/pt/dist/main.js': 'x', 'vendor/pt/package.json': '{ "name": "ponytail" }' } });
  write(path.join(dist.dir, 'opencode.jsonc'), JSON.stringify({ plugins: ['./vendor/pt/dist/main.js'] }));
  assert.equal(companionsInstalled({ directory: dist.dir, env: dist.env }).ponytail, true, 'the nearest package.json above the file names it, whatever the path is called');
});

test('a plugin file in a plugins folder never takes the name of the project package.json above the config folder', (t) => {
  const w = opencodeWorld(t, { files: { 'package.json': '{ "name": "ponytail" }', '.opencode/plugins/ponytail.js': 'x', '.opencode/plugins/mine.js': 'x' } });
  assert.deepEqual(companionsInstalled({ directory: w.dir, env: w.env }), { ponytail: null, superpowers: false }, 'a project that happens to be called ponytail does not make its plugin files ponytail');
});

test('an ambiguous local ponytail is unknown, which counts as missing under require and the refusal still says how to install it', (t) => {
  const w = opencodeWorld(t, { files: { '.opencode/plugins/ponytail.js': 'x' } });
  const status = companionStatus({ companions: { ponytail: 'require' } }, opencodeRt(w), {}, w.dir);
  assert.deepEqual([status.required, status.unknown.includes('ponytail')], [['ponytail'], true]);
  const refusal = requiredCompanionsProblem({ companions: { ponytail: 'require' } }, opencodeRt(w), {}, w.dir);
  assert.match(refusal, /ponytail could not be detected in opencode/);
  assert.match(refusal, /"name": "ponytail"/, 'names the package.json fix');
  assert.match(refusal, /Install it once: opencode plugin add @dietrichgebert\/ponytail/);
  assert.match(refusal, /restart opencode/);
});

test('pluginNameOf matches the plugin\'s identity, never text elsewhere in a path', () => {
  const names = (list) => list.map(pluginNameOf);
  assert.deepEqual(names(['@dietrichgebert/ponytail', 'ponytail@1.2', 'github:DietrichGebert/ponytail#main', 'git+https://github.com/DietrichGebert/ponytail.git#v1', 'ponytail.js', '/x/ponytail/index.js', './plugins/ponytail', 'file:///x/ponytail.ts']), Array(8).fill('ponytail'));
  assert.equal(pluginNameOf('superpowers@git+https://github.com/obra/superpowers.git'), 'superpowers');
  for (const other of ['file:///home/ponytail/projects/unrelated-plugin.js', '@acme/superpowers-extra', 'github:ponytail-fans/other', '/superpowers/team/tool.js']) assert.notEqual(['ponytail', 'superpowers'].includes(pluginNameOf(other)), true, other);
  assert.equal(pluginNameOf('  '), null);
});

test('opencode: a disabled entry is not an install; a disabling entry next to an enabling one is unknown; a config that cannot be read is unknown', (t) => {
  const off = opencodeWorld(t, { project: ['-ponytail'] });
  assert.deepEqual(companionsInstalled({ directory: off.dir, env: off.env }), { ponytail: false, superpowers: false });
  const both = opencodeWorld(t, { global: ['@dietrichgebert/ponytail'], project: ['-ponytail', 'superpowers@git+https://github.com/obra/superpowers.git'] });
  assert.deepEqual(companionsInstalled({ directory: both.dir, env: both.env }), { ponytail: null, superpowers: true });
  const stray = opencodeWorld(t, { global: ['file:///home/ponytail/projects/unrelated-plugin.js'] });
  assert.deepEqual(companionsInstalled({ directory: stray.dir, env: stray.env }), { ponytail: false, superpowers: false });
  const denied = opencodeWorld(t, { project: '{ "plugins": [] }' });
  fs.rmSync(path.join(denied.dir, 'opencode.jsonc'));
  fs.mkdirSync(path.join(denied.dir, 'opencode.jsonc'));
  assert.deepEqual(configuredPlugins({ directory: denied.dir, env: denied.env }).unreadable, [path.join(denied.dir, 'opencode.jsonc')], 'a path that cannot be read is unreadable, not absent');
  assert.deepEqual(companionsInstalled({ directory: denied.dir, env: denied.env }), { ponytail: null, superpowers: null });
});

test('Claude Code: a registry that cannot be read or parsed is unknown, a missing one is none installed', (t) => {
  const dir = configDir(t, ['ponytail@ponytail']);
  assert.deepEqual(claude.create({ CLAUDE_CONFIG_DIR: dir }).companionsInstalled(), { ponytail: true, superpowers: false });
  write(path.join(dir, 'plugins', 'installed_plugins.json'), '{ not json');
  const rt = claude.create({ CLAUDE_CONFIG_DIR: dir });
  assert.deepEqual(rt.companionsInstalled(), { ponytail: null, superpowers: null });
  assert.equal(rt.capabilities.has('ponytail'), false);
  assert.equal(claude.readInstalledPlugins({ CLAUDE_CONFIG_DIR: dir }), null);
  assert.equal(claude.readInstalledPlugins({ CLAUDE_CONFIG_DIR: configDir(t) }).size, 0);
  const status = companionStatus({ companions: { ponytail: 'require' } }, rt, {});
  assert.deepEqual([status.missing, status.unknown, status.required], [[], ['ponytail', 'superpowers'], ['ponytail']]);
  assert.match(requiredCompanionsProblem({ companions: { ponytail: 'require' } }, rt, {}), /ponytail could not be detected in Claude Code, so it counts as missing/);
});
