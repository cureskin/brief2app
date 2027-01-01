// Profiles in opencode's format: the permission rules built from `tools`, the model from the org's tiers, the whole
// catalog exported and checked against opencode's agent frontmatter shape, and the per-run generated profiles
// (<repo>-developer, compliance-*) written to .opencode/agents in that format and found again by discover().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, tmpProject, write } from './helpers.mjs';
import { onboarded, repoMap } from './onboard-helpers.mjs';
import { parseFrontmatter } from '../lib/util/frontmatter.mjs';
import { checkProfile, discover } from '../lib/core/profiles/catalog.mjs';
import { runtime } from '../lib/runtime/index.mjs';
import * as op from '../lib/runtime/opencode-profile.mjs';
import * as pp from '../lib/core/project/project-profile.mjs';

const BUILT_IN = fs.readdirSync(path.join(ROOT, 'agents'), { recursive: true }).filter((f) => f.endsWith('.md')).map((f) => path.join(ROOT, 'agents', f));
const opencodeRt = runtime({ B2A_RUNTIME: 'opencode' });
const xBlock = (role, extra = '') => `x-brief2app:\n  role: ${role}\n  tier: delivery\n${extra}  goals: [g]\n  inputs: []\n  outputs: [{ artifact: task-result, schema: task-result.schema.json }]\n  budget: { maxTokens: 10000, maxUsd: 1 }\n`;

/** opencode 2.x agent frontmatter (https://opencode.ai/docs/agents), written out here independently of lib/. */
function assertOpencodeAgentShape(fm, label) {
  const known = ['name', 'description', 'mode', 'model', 'system', 'permissions', 'steps', 'hidden', 'color', 'disabled', 'request', 'x-brief2app'];
  for (const k of Object.keys(fm)) assert.ok(known.includes(k), `${label}: unknown key ${k}`);
  assert.equal(typeof fm.description, 'string', label);
  assert.ok(['primary', 'subagent', 'all'].includes(fm.mode), `${label}: mode`);
  if (fm.model !== undefined) assert.match(fm.model, /^[^/\s]+\/[^\s#]+(#\S+)?$/, `${label}: model is provider/model#variant`);
  if (fm.steps !== undefined) assert.ok(Number.isInteger(fm.steps) && fm.steps > 0, label);
  assert.ok(Array.isArray(fm.permissions ?? []), `${label}: permissions is a list, not a map`);
  for (const r of fm.permissions ?? []) {
    assert.deepEqual(Object.keys(r).sort(), ['action', 'effect', 'resource'], label);
    assert.ok(['allow', 'ask', 'deny'].includes(r.effect), label);
    assert.ok(Object.values(r).every((v) => typeof v === 'string' && v), label);
  }
  assert.equal(fm.tools, undefined, `${label}: opencode 2 reads a Markdown file with permissions as V2, where tools is ignored`);
}

test('toPermissions: no tools means every tool, so only the denylist applies', () => {
  assert.deepEqual(op.toPermissions(undefined, undefined), { permissions: [], unmapped: [] });
  assert.deepEqual(op.toPermissions(undefined, 'Bash, Write').permissions, [
    { action: 'shell', resource: '*', effect: 'deny' }, { action: 'edit', resource: '*', effect: 'deny' },
  ]);
});

test('toPermissions: a tools allowlist denies everything, then allows each tool and keeps opencode\'s .env default for reads', () => {
  const { permissions, unmapped } = op.toPermissions('Read, Write, Edit, Glob, Bash(git diff *), Bash(git log *), WebFetch, LSP', undefined);
  assert.deepEqual(unmapped, ['LSP']);
  assert.deepEqual(permissions, [
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'read', resource: '*', effect: 'allow' },
    { action: 'edit', resource: '*', effect: 'allow' },
    { action: 'glob', resource: '*', effect: 'allow' },
    { action: 'shell', resource: 'git diff *', effect: 'allow' },
    { action: 'shell', resource: 'git log *', effect: 'allow' },
    { action: 'webfetch', resource: '*', effect: 'allow' },
    { action: 'external_directory', resource: '*', effect: 'allow' },
    { action: 'read', resource: '*.env', effect: 'ask' },
    { action: 'read', resource: '*.env.*', effect: 'ask' },
    { action: 'read', resource: '*.env.example', effect: 'allow' },
  ]);
});

test('toPermissions: a bare Bash covers its patterns, a list form works, duplicates collapse, the denylist comes last', () => {
  const { permissions } = op.toPermissions(['Bash(git status *)', 'Bash', 'Write', 'Edit', 'Agent', 'Skill', 'AskUserQuestion', 'TodoWrite'], 'Bash(rm *)');
  assert.deepEqual(permissions.filter((r) => r.action === 'shell'), [{ action: 'shell', resource: '*', effect: 'allow' }, { action: 'shell', resource: 'rm *', effect: 'deny' }]);
  assert.equal(permissions.filter((r) => r.action === 'edit').length, 1, 'Write and Edit are one opencode action');
  assert.deepEqual(permissions.filter((r) => ['subagent', 'skill', 'question', 'todowrite'].includes(r.action)).map((r) => r.action), ['subagent', 'skill', 'question', 'todowrite']);
  assert.deepEqual(permissions.at(-1), { action: 'shell', resource: 'rm *', effect: 'deny' });
  assert.ok(!permissions.some((r) => r.action === 'read'), 'no read tool, no .env rules');
});

test('exportProfile: every plugin profile becomes a valid opencode agent that checkProfile accepts, with its x-brief2app block', () => {
  assert.equal(BUILT_IN.length, 27);
  for (const file of BUILT_IN) {
    const text = fs.readFileSync(file, 'utf8');
    const exported = op.exportProfile(text);
    const { frontmatter: fm, body } = parseFrontmatter(exported, file);
    const source = parseFrontmatter(text, file);
    assertOpencodeAgentShape(fm, file);
    assert.equal(fm.name, source.frontmatter.name);
    assert.equal(fm.description, source.frontmatter.description);
    assert.equal(fm.mode, 'subagent');
    assert.equal(fm.model, undefined, 'no org tier: inherit the session model');
    assert.deepEqual(fm['x-brief2app'], source.frontmatter['x-brief2app']);
    assert.equal(body, source.body, 'the system prompt is untouched');
    assert.equal(op.check(fm, file).length, 0, op.check(fm, file).join('\n'));
    const checked = checkProfile(exported, file, { plugin: false });
    assert.deepEqual(checked.errors, [], file);
    assert.equal(checked.profile.x.role, fm.name);
    if (source.frontmatter.tools) assert.deepEqual(fm.permissions.at(0), { action: '*', resource: '*', effect: 'deny' }, `${file}: an allowlist starts from deny`);
    else assert.equal(fm.permissions, undefined);
  }
});

test('exportProfile: the model comes from agents.models, then agents.tiers, only as provider/model; steps from maxTurns; Claude-only keys are dropped', () => {
  const text = '---\nname: qa\ndescription: Checks.\ntools: Read\nmodel: sonnet\neffort: high\nmaxTurns: 20\ncolor: blue\nomitClaudeMd: true\nisolation: worktree\n' + xBlock('qa', '  modelTier: build\n') + '---\nBody.\n';
  const fmOf = (opts) => parseFrontmatter(op.exportProfile(text, opts)).frontmatter;
  assert.equal(fmOf({}).model, undefined);
  assert.equal(fmOf({ tiers: { build: 'sonnet' } }).model, undefined, 'a Claude model name is not an opencode model');
  assert.equal(fmOf({ tiers: { build: 'anthropic/claude-sonnet-5-5#high' } }).model, 'anthropic/claude-sonnet-5-5#high');
  assert.equal(fmOf({ tiers: { build: 'anthropic/a' }, models: { qa: 'openai/gpt-5' } }).model, 'openai/gpt-5');
  const fm = fmOf({});
  assert.equal(fm.steps, 20);
  for (const k of ['tools', 'effort', 'maxTurns', 'color', 'omitClaudeMd', 'isolation']) assert.equal(fm[k], undefined, k);
});

test('exportProfile: keeps leading comment lines and extra comments, drops x-brief2app on request, leaves an opencode profile alone', () => {
  const text = '---\n# generated by something\nname: qa\ndescription: Checks.\nx-brief2app:\n  role: qa\n---\nBody.\n';
  const out = op.exportProfile(text, { comments: [op.INSTALL_MARKER], meta: false });
  assert.match(out, /^---\n# generated by something\n# generated by brief2app opencode install/);
  assert.equal(parseFrontmatter(out).frontmatter['x-brief2app'], undefined);
  assert.equal(op.exportProfile(out), out, 'already in opencode format');
  assert.equal(op.exportProfile('---\nname: a\ndescription: d\npermissions: []\n---\nx'), '---\nname: a\ndescription: d\npermissions: []\n---\nx');
});

test('check: unknown keys, bad mode, model, steps and permission rules are errors', () => {
  const ok = { name: 'a', description: 'd', mode: 'subagent', model: 'p/m#v', steps: 3, permissions: [{ action: 'read', resource: '*', effect: 'ask' }] };
  assert.deepEqual(op.check(ok, 'f'), []);
  const errs = op.check({ ...ok, tools: 'Read', mode: 'worker', model: 'sonnet', steps: 0, permissions: [{ action: 'read', resource: '*', effect: 'maybe' }, { action: 'read' }, 'x'] }, 'f');
  for (const re of [/unknown opencode frontmatter key "tools"/, /mode must be one of/, /model "sonnet" must be provider\/model/, /steps must be a positive integer/, /permissions\[0\]\.effect/, /permissions\[1\] needs/, /permissions\[2\] needs/]) {
    assert.ok(errs.some((e) => re.test(e)), `${re}: ${errs.join(' | ')}`);
  }
  assert.match(op.check({ ...ok, permissions: 'allow' }, 'f')[0], /permissions must be a list/);
  assert.equal(op.matches({ mode: 'subagent' }), true);
  assert.equal(op.matches({ permissions: [] }), true);
  assert.equal(op.matches({ tools: 'Read', model: 'sonnet' }), false);
  assert.equal(op.matches(undefined), false);
});

test('checkProfile: an opencode-format profile is validated as opencode, a Claude one as before', () => {
  const x = xBlock('a');
  const bad = checkProfile(`---\nname: a\ndescription: d\nmode: subagent\nmodel: sonnet\n${x}---\nbody`, 'a.md', { plugin: false });
  assert.match(bad.errors.join('\n'), /model "sonnet" must be provider\/model/);
  const good = checkProfile(`---\nname: a\ndescription: d\nmode: subagent\nmodel: anthropic/claude-sonnet-5-5\n${x}---\nbody`, 'a.md', { plugin: false });
  assert.deepEqual(good.errors, []);
  assert.match(checkProfile(`---\nname: a\ndescription: d\ntools: Nope\n${x}---\nbody`, 'a.md', { plugin: false }).errors.join(), /unknown tool "Nope"/);
});

test('discover reads a profile written for opencode and the roles of the installed copies stay with the plugin', (t) => {
  const dir = tmpProject(t);
  const exported = op.exportProfile(fs.readFileSync(path.join(ROOT, 'agents', 'review', 'code-reviewer.md'), 'utf8'), { comments: [op.INSTALL_MARKER], meta: false });
  write(path.join(dir, '.opencode', 'agents', 'code-reviewer.md'), exported);
  write(path.join(dir, '.opencode', 'agents', 'data-engineer.md'), op.exportProfile(`---\nname: data-engineer\ndescription: Pipelines.\ntools: Read\n${xBlock('data-engineer')}---\nBuilds.\n`));
  const r = discover({ projectRoot: dir, home: path.join(dir, 'home'), env: { B2A_RUNTIME: 'opencode' } });
  assert.deepEqual(r.errors, []);
  assert.equal(r.profiles['data-engineer'].origin, 'project');
  assert.equal(r.profiles['data-engineer'].frontmatter.mode, 'subagent');
  assert.equal(r.profiles['code-reviewer'].origin, 'built-in', 'an installed copy has no x-brief2app block: the plugin\'s profile stays the source');
  assert.deepEqual(r.warnings, []);
});

test('writeDevelopers under opencode: the <repo>-developer profile is written in opencode format with its marker, tier model and metadata', (t) => {
  const { root, dir } = onboarded(t);
  const config = { agents: { tiers: { build: 'anthropic/claude-sonnet-5-5' } } };
  const out = pp.writeDevelopers({ root, profileDir: dir, project: 'shop', repos: ['api'], config, rt: opencodeRt });
  const file = path.join(root, '.opencode', 'agents', 'api-developer.md');
  assert.deepEqual([out.written, out.errors], [[file, path.join(root, '.claude', 'agents', 'api-developer.md')], []], 'the Claude Code copy is written too');
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(pp.DEV_MARKER));
  const { frontmatter: fm, body } = parseFrontmatter(text);
  assertOpencodeAgentShape(fm, file);
  assert.equal(fm.model, 'anthropic/claude-sonnet-5-5');
  assert.equal(fm['x-brief2app'].role, 'api-developer');
  assert.ok(body.includes('## Your repo'));
  assert.deepEqual(checkProfile(text, file, { plugin: false }).errors, []);
  const found = discover({ projectRoot: root, home: path.join(root, 'home'), env: { B2A_RUNTIME: 'opencode' } });
  assert.equal(found.profiles['api-developer'].file, file);
  assert.equal(pp.writeDevelopers({ root, profileDir: dir, project: 'shop', repos: ['api'], config, rt: opencodeRt }).written[0], file, 'regenerated over its own marker');
  fs.writeFileSync(file, '---\nname: api-developer\ndescription: mine\nmode: subagent\n---\nmine\n');
  assert.deepEqual(pp.writeDevelopers({ root, profileDir: dir, project: 'shop', repos: ['api'], rt: opencodeRt }).kept, [file], 'a hand-written profile is kept');
  assert.equal(repoMap('api').repo, 'api');
});
