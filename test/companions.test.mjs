// Companion plugins (ADR-031): detection by the Claude adapter, the org-config key and init-run's non-blocking warnings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as claude from '../lib/runtime/claude.mjs';
import * as neutral from '../lib/runtime/neutral.mjs';
import { companionWarnings, companionStatus, COMPANION_INSTALL, matcherProblem, DEVELOPER_MATCHER, SUPERPOWERS_SKILLS } from '../lib/companions.mjs';
import { resolveConfig, validateLayer } from '../lib/resolve-config.mjs';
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

test('companionWarnings: Claude Code only; missing plugins, an unscoped ponytail, and off silences each', (t) => {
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

test('companionStatus: the onboarding preflight lists missing recommended plugins with their install commands', () => {
  const rt = (caps) => ({ id: 'claude-code', capabilities: new Set(caps) });
  const none = companionStatus({}, rt([]), {});
  assert.deepEqual(none.missing, ['ponytail', 'superpowers']);
  assert.deepEqual(none.plugins.map((p) => [p.name, p.mode, p.installed]), [['ponytail', 'recommend', false], ['superpowers', 'recommend', false]]);
  assert.deepEqual(none.plugins[0].install, [...COMPANION_INSTALL.ponytail]);
  const off = companionStatus({ companions: { ponytail: 'off' } }, rt(['superpowers']), {});
  assert.deepEqual(off.missing, []);
  const both = companionStatus({}, rt(['ponytail', 'superpowers']), {});
  assert.deepEqual(both.missing, []);
  assert.match(both.plugins[0].matcher.problem, /not set/);
  assert.equal(both.plugins[0].matcher.set, DEVELOPER_MATCHER);
  assert.equal(companionStatus({}, rt(['ponytail']), { PONYTAIL_SUBAGENT_MATCHER: DEVELOPER_MATCHER }).plugins[0].matcher, undefined);
  const neutralRt = companionStatus({}, { id: 'neutral', capabilities: new Set() }, {});
  assert.deepEqual([neutralRt.missing, neutralRt.plugins[0].installed], [[], null]);
});
