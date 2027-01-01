// The converters behind the runtime mirror (ADR-036): Claude Code and opencode agents and commands in each other's format,
// and the rule they share: never broader rights than the source. permissions -> tools is checked rule by rule, then a round
// trip of every plugin profile (tools -> permissions -> tools) must not widen it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './helpers.mjs';
import { parseFrontmatter } from '../lib/util/frontmatter.mjs';
import { fromOpencode } from '../lib/runtime/claude-mirror.mjs';
import { fromClaude } from '../lib/runtime/opencode-mirror.mjs';
import { TOOL_ACTIONS, exportProfile, fromPermissions, toPermissions } from '../lib/runtime/opencode-profile.mjs';

const rule = (action, resource, effect) => ({ action, resource, effect });
const oc = (fm, body = 'Body.\n') => `---\n${fm}---\n${body}`;
const toolsOf = (r) => (r.tools ?? []);

test('fromPermissions: the base policy allows everything, so a bare agent gets every mapped tool and still protects .env files', () => {
  const r = fromPermissions([]);
  assert.deepEqual(r.tools, ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'WebFetch', 'WebSearch', 'Agent', 'Skill', 'TodoWrite', 'AskUserQuestion']);
  assert.deepEqual(r.disallowedTools, ['Read(**/*.env)', 'Read(**/*.env.*)'], 'opencode asks before reading a .env file: Claude Code must not read it freely');
  assert.deepEqual(r.notes, []);
});

test('fromPermissions: the last matching rule wins, and ask counts as not allowed', () => {
  assert.ok(!fromPermissions([rule('edit', '*', 'deny')]).tools.includes('Edit'));
  assert.ok(!fromPermissions([rule('shell', '*', 'ask')]).tools.includes('Bash'));
  const back = fromPermissions([rule('edit', '*', 'deny'), rule('edit', '*', 'allow')]);
  assert.ok(back.tools.includes('Edit') && back.tools.includes('Write'), 'a later allow-all lifts the deny');
  assert.ok(!fromPermissions([rule('*', '*', 'deny'), rule('read', '*', 'allow')]).tools.includes('Bash'));
  assert.deepEqual(fromPermissions([rule('*', '*', 'deny'), rule('read', '*', 'allow')]).disallowedTools, [], 'an allow-all read after the base policy lifts its .env asks, in opencode too');
  assert.deepEqual(fromPermissions([rule('read', '*.env', 'deny')]).disallowedTools, ['Read(**/*.env)', 'Read(**/*.env.*)']);
});

test('fromPermissions: a shell pattern narrows an allowed shell, or is the only shell allowed after a deny', () => {
  const narrowed = fromPermissions([rule('shell', 'git push *', 'deny'), rule('shell', 'rm *', 'ask')]);
  assert.ok(narrowed.tools.includes('Bash'));
  assert.deepEqual(narrowed.disallowedTools.filter((d) => d.startsWith('Bash')), ['Bash(git push *)', 'Bash(rm *)']);
  const only = fromPermissions([rule('shell', '*', 'deny'), rule('shell', 'git diff *', 'allow'), rule('shell', 'git log *', 'allow'), rule('shell', 'git log *', 'deny')]);
  assert.ok(only.tools.includes('Bash(git diff *)') && !only.tools.includes('Bash') && !only.tools.includes('Bash(git log *)'), 'a later deny of the same pattern removes it');
});

test('fromPermissions: a rule limited to some paths has no safe equivalent, so the tool is dropped and the reason listed', () => {
  const limited = fromPermissions([rule('edit', 'docs/**', 'deny')]);
  assert.ok(!limited.tools.includes('Edit') && !limited.tools.includes('Write'));
  assert.match(limited.notes[0], /Edit is not allowed: the rule "deny edit docs\/\*\*" has no Claude Code equivalent/);
  const allowOnly = fromPermissions([rule('*', '*', 'deny'), rule('edit', 'docs/**', 'allow')]);
  assert.ok(!allowOnly.tools.includes('Edit'));
  assert.match(allowOnly.notes[0], /limits it to some resources/);
});

test('fromPermissions: nothing allowed is refused, because a Claude Code agent without a tools list has every tool', () => {
  const r = fromPermissions([rule('*', '*', 'deny')]);
  assert.deepEqual(r.tools, []);
  assert.match(r.refuse, /no tool is allowed/);
});

test('round trip: the tools of every plugin profile survive tools -> permissions -> tools without widening', () => {
  for (const f of fs.readdirSync(path.join(ROOT, 'agents'), { recursive: true }).filter((n) => n.endsWith('.md'))) {
    const fm = parseFrontmatter(fs.readFileSync(path.join(ROOT, 'agents', f), 'utf8')).frontmatter;
    if (!fm.tools) continue;
    const actions = (list) => new Set(list.map((t) => TOOL_ACTIONS[t.trim().replace(/\(.*\)$/, '')]).filter(Boolean));
    const allowed = actions(String(fm.tools).split(','));
    const back = fromPermissions(toPermissions(fm.tools, fm.disallowedTools).permissions);
    for (const a of actions(back.tools)) assert.ok(allowed.has(a), `${f}: ${a} was never allowed`);
    for (const a of allowed) assert.ok(actions(back.tools).has(a), `${f}: ${a} was lost`);
  }
});

test('Claude Code agent -> opencode: permissions from tools, steps from maxTurns, the model dropped, and what is dropped is listed', () => {
  const r = fromClaude('agent', '---\nname: reviewer\ndescription: Reviews.\ntools: Read, Grep, Bash(git diff *)\nmodel: opus\neffort: high\nmaxTurns: 9\ncolor: blue\n---\nReview it.\n');
  const { frontmatter: fm, body } = parseFrontmatter(r.text);
  assert.deepEqual([fm.name, fm.mode, fm.steps, body], ['reviewer', 'subagent', 9, 'Review it.\n']);
  assert.deepEqual(fm.permissions.filter((p) => p.effect === 'allow').map((p) => `${p.action}:${p.resource}`), ['read:*', 'grep:*', 'shell:git diff *', 'external_directory:*', 'read:*.env.example']);
  assert.deepEqual(r.dropped.sort(), ['color', 'effort', 'model']);
});

test('Claude Code agent -> opencode: a hook, a permission mode or worktree isolation limits the agent and has no equivalent, so it is not converted', () => {
  for (const [line, why] of [['hooks: {}\n', /hooks/], ['permissionMode: plan\n', /permissionMode/], ['isolation: worktree\n', /isolation/]]) {
    assert.match(fromClaude('agent', `---\nname: a\ndescription: d\n${line}---\nB\n`).refuse, why);
  }
});

test('Claude Code agent -> opencode: a deny rule opencode would not match is not converted (it would widen the agent)', () => {
  const agent = (extra) => `---\nname: a\ndescription: d\n${extra}---\nB\n`;
  assert.match(fromClaude('agent', agent('disallowedTools: Read(./secrets/**)\n')).refuse, /path rule/);
  assert.match(fromClaude('agent', agent('disallowedTools: Bash(rm:*)\n')).refuse, /prefix form/);
  assert.match(fromClaude('agent', agent('disallowedTools: mcp__db__drop\n')).refuse, /not a tool name|no permission for/);
  const ok = fromClaude('agent', agent('disallowedTools: Bash(rm *), WebFetch\n'));
  assert.deepEqual(parseFrontmatter(ok.text).frontmatter.permissions.filter((p) => p.effect === 'deny').map((p) => `${p.action}:${p.resource}`), ['shell:rm *', 'webfetch:*']);
  assert.match(fromClaude('agent', '---\nname: a\n---\nB\n').refuse, /description/);
  assert.match(fromClaude('agent', '---\nname: a\ndescription: d\nmode: subagent\n---\nB\n').refuse, /already in opencode/);
  assert.match(fromClaude('agent', 'no frontmatter').refuse, /needs a name/);
  assert.match(fromClaude('agent', '---\nname: [\n---\nB').refuse, /YAML/);
});

test('opencode agent -> Claude Code: tools and disallowedTools from permissions, maxTurns from steps, the model dropped', () => {
  const r = fromOpencode('agent', oc('description: Reads.\nmode: subagent\nmodel: anthropic/claude-sonnet-5-5#high\nsteps: 7\npermissions:\n  - { action: "*", resource: "*", effect: deny }\n  - { action: read, resource: "*", effect: allow }\n  - { action: shell, resource: "git diff *", effect: allow }\n'), { name: 'reads' });
  const fm = parseFrontmatter(r.text).frontmatter;
  assert.deepEqual([fm.name, fm.tools, fm.maxTurns, fm.disallowedTools], ['reads', 'Read, Bash(git diff *)', 7, undefined]);
  assert.ok(r.dropped.includes('mode') && r.dropped.includes('model'));
});

test('opencode agent -> Claude Code: a disabled agent, V1 fields, no tool left, a bad name or a missing description are not converted', () => {
  const name = 'x';
  assert.match(fromOpencode('agent', oc('description: d\ndisabled: true\n'), { name }).refuse, /disabled/);
  assert.match(fromOpencode('agent', oc('description: d\npermission:\n  edit: deny\n'), { name }).refuse, /V1 field "permission"/);
  assert.match(fromOpencode('agent', oc('description: d\ntools:\n  write: false\n'), { name }).refuse, /V1 field "tools"/);
  assert.match(fromOpencode('agent', oc('description: d\npermissions:\n  - { action: "*", resource: "*", effect: deny }\n'), { name }).refuse, /no tool is allowed/);
  assert.match(fromOpencode('agent', oc('description: d\n'), { name: 'Bad_Name' }).refuse, /not a Claude Code agent name/);
  assert.match(fromOpencode('agent', oc('mode: all\n'), { name }).refuse, /description/);
  assert.match(fromOpencode('agent', oc('description: d\npermissions: nope\n'), { name }).refuse, /list of rules/);
});

test('opencode agent -> Claude Code: a generated per-run profile converts back to the tools it was built from', () => {
  const source = fs.readFileSync(path.join(ROOT, 'agents', 'review', 'code-reviewer.md'), 'utf8');
  const exported = exportProfile(source, { meta: true });
  const back = fromOpencode('agent', exported, { name: 'code-reviewer' });
  const fm = parseFrontmatter(back.text).frontmatter;
  assert.deepEqual(fm.tools.split(', ').sort(), ['Bash(git diff *)', 'Bash(git log *)', 'Edit', 'Glob', 'Grep', 'MultiEdit', 'NotebookEdit', 'Read', 'Write']);
  assert.equal(fm['x-brief2app'].role, 'code-reviewer');
});

test('commands: the description is carried, host-only keys dropped and listed, anything that changes rights or meaning refused', () => {
  const fromCc = fromClaude('command', '---\ndescription: Review it\nargument-hint: <file>\nallowed-tools: Bash(git diff:*)\nmodel: haiku\n---\nReview $ARGUMENTS.\n');
  assert.deepEqual([fromCc.text, fromCc.dropped.sort()], ['---\ndescription: Review it\n---\nReview $ARGUMENTS.\n', ['allowed-tools', 'argument-hint', 'model']]);
  assert.equal(fromClaude('command', '# Deploy\nShip it.\n').text, '---\ndescription: Deploy\n---\n# Deploy\nShip it.\n', 'no description: its first line, as both CLIs show');
  assert.match(fromClaude('command', '---\ncontext: fork\n---\nB').refuse, /"context"/);
  assert.match(fromClaude('command', 'Status: !`git status`').refuse, /shell block/);
  assert.match(fromClaude('command', 'Read @src/app.ts first').refuse, /@path/);
  assert.equal(fromClaude('command', 'mail me at a@b.com').text.includes('a@b.com'), true, 'an address is not a file reference');
  assert.match(fromOpencode('command', '---\nagent: plan\n---\nB').refuse, /"agent"/);
  assert.deepEqual(fromOpencode('command', '---\ndescription: d\nmodel: x/y\nsubagent: true\n---\nGo $1').dropped.sort(), ['model', 'subagent']);
  assert.match(fromOpencode('command', '---\n: [\n---\nB').refuse, /YAML/);
  assert.match(fromClaude('skill', 'x').refuse, /not converted/);
  assert.deepEqual(toolsOf({}), []);
});
