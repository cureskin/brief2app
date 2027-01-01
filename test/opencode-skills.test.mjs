// The skills for opencode: Claude Code's text substitutions resolved from the plugin root, data folder and install
// options, the session id taken from the shell variable opencode sets, Claude-only frontmatter dropped, references
// pointing at the rendered skill folders, and no substitution left in any file of any skill.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './helpers.mjs';
import { parseFrontmatter } from '../lib/util/frontmatter.mjs';
import { SKILL_VARS, SKILL_VAR_PATTERN } from '../lib/hosts/claude-code/adapter.mjs';
import * as sk from '../lib/hosts/opencode/skills.mjs';

const ctx = { pluginRoot: ROOT, dataDir: '/data/b2a', skillsDir: '/proj/.opencode/skills', orgConfigPath: 'github:acme/org/config.yaml@main', selfImprove: 'local' };
const SKILLS = fs.readdirSync(path.join(ROOT, 'skills'));

test('renderText resolves every Claude Code substitution and points skill references at the rendered folders', () => {
  const src = [
    'B2A=`B2A_DEPS_DIR="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/bin/brief2app.mjs"`',
    '`B2A gate R G2 --session "${CLAUDE_SESSION_ID}" --user-org-config \'${user_config.orgConfigPath}\' --user-self-improve \'${user_config.selfImprove}\'`',
    'See ${CLAUDE_PLUGIN_ROOT}/skills/build/reference/phases.md and ${CLAUDE_PLUGIN_ROOT}/docs/EXISTING-PROJECTS.md; run `status $ARGUMENTS`.',
    'Then /brief2app:build --resume X, or /brief2app:onboard. Agents: brief2app:delivery:developer, brief2app:leadership:architect, `brief2app:review:<role>`.',
    'Profiles go to W/.claude/agents/<repo>-developer.md.',
  ].join('\n');
  const out = sk.renderText(src, ctx);
  assert.ok(out.includes(`B2A_DEPS_DIR="/data/b2a" node "${ROOT}/bin/brief2app-opencode.mjs"`));
  assert.ok(!out.includes('B2A_RUNTIME'), 'the host is pinned by the entry, not by skill text');
  assert.ok(out.includes('--session "$OPENCODE_SESSION_ID"'));
  assert.ok(out.includes("--user-org-config 'github:acme/org/config.yaml@main' --user-self-improve 'local'"));
  assert.ok(out.includes('/proj/.opencode/skills/brief2app-build/reference/phases.md'), 'a reference to another skill folder points at its rendered copy');
  assert.ok(out.includes(`${ROOT}/docs/EXISTING-PROJECTS.md`), 'other plugin files stay in the plugin folder');
  assert.ok(out.includes('status <arguments>'));
  assert.ok(out.includes('/brief2app-build --resume X, or /brief2app-onboard'));
  assert.ok(out.includes('Agents: developer, architect, `<role>`.'));
  assert.ok(out.includes('W/.opencode/agents/<repo>-developer.md'));
  assert.ok(!SKILL_VAR_PATTERN.test(out));
});

test('renderText: defaults for the options, a quote in an option is refused, a substitution it does not know throws', () => {
  const bare = sk.renderText('--user-org-config \'${user_config.orgConfigPath}\' \'${user_config.selfImprove}\'', { ...ctx, orgConfigPath: undefined, selfImprove: undefined });
  assert.equal(bare, "--user-org-config '' 'on'");
  assert.throws(() => sk.renderText('x', { ...ctx, orgConfigPath: "a'b" }), /orgConfigPath must not contain a quote/);
  assert.throws(() => sk.renderText('x', { ...ctx, selfImprove: 'a\nb' }), /selfImprove must not contain/);
  assert.throws(() => sk.renderText('a ${CLAUDE_PLUGIN_BIN} b', ctx), /still has the Claude Code substitution \$\{CLAUDE_PLUGIN_BIN\}/);
  assert.throws(() => sk.renderText('a ${user_config.other} b', ctx), /still has the Claude Code substitution/);
  assert.equal(sk.renderText('plain ${shell_var} text', ctx), 'plain ${shell_var} text', 'only Claude Code substitutions are checked');
});

test('SKILL_VARS lists every substitution the skills use, and the renderer resolves each one', () => {
  const used = new Set();
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    for (const m of fs.readFileSync(p, 'utf8').matchAll(/\$\{(?:CLAUDE_[A-Z_]+|user_config\.[A-Za-z]+)\}|\$ARGUMENTS/g)) used.add(m[0]);
  });
  walk(path.join(ROOT, 'skills'));
  const known = new Set(Object.values(SKILL_VARS));
  assert.deepEqual([...used].filter((u) => !known.has(u)), [], 'a new substitution in skills/ needs a SKILL_VARS entry and a rendering rule');
  const all = Object.values(SKILL_VARS).join(' ');
  assert.ok(!sk.renderText(all, ctx).includes('${'));
});

test('renderSkillMd keeps the description and invocation flag, drops the Claude Code keys, and adds the marker and the notes', () => {
  const text = fs.readFileSync(path.join(ROOT, 'skills', 'build', 'SKILL.md'), 'utf8');
  const out = sk.renderSkillMd(text, 'build', ctx);
  const { frontmatter: fm, body } = parseFrontmatter(out);
  assert.deepEqual(Object.keys(fm), ['name', 'description', 'disable-model-invocation']);
  assert.equal(fm.name, 'brief2app-build');
  assert.equal(fm['disable-model-invocation'], true);
  assert.ok(fm.description.includes('(or /brief2app-build)'), 'the description names the opencode command');
  assert.ok(out.startsWith('---\n# generated by brief2app opencode install: edits are overwritten\n'));
  assert.ok(body.includes('**Running on opencode.**') && body.includes('# brief2app orchestrator'));
  assert.ok(!out.includes('allowed-tools') && !out.includes('argument-hint'));
  const status = parseFrontmatter(sk.renderSkillMd(fs.readFileSync(path.join(ROOT, 'skills', 'status', 'SKILL.md'), 'utf8'), 'status', ctx)).frontmatter;
  assert.equal(status['disable-model-invocation'], undefined, 'a skill the model may start stays so');
});

test('renderCommand loads the skill with the command arguments', () => {
  const out = sk.renderCommand(fs.readFileSync(path.join(ROOT, 'skills', 'approve', 'SKILL.md'), 'utf8'), 'approve', ctx);
  const { frontmatter, body } = parseFrontmatter(out);
  assert.ok(frontmatter.description.startsWith('Show the pending brief2app gate'));
  assert.equal(body, 'Load the `brief2app-approve` skill with the skill tool and follow it exactly. Arguments: $ARGUMENTS\n');
});

test('planSkills renders every file of every skill folder, with no Claude Code substitution left anywhere', () => {
  const plan = sk.planSkills({ ...ctx, commandsDir: '/proj/.opencode/commands' });
  const files = plan.map((p) => p.file);
  assert.equal(new Set(files).size, files.length, 'no file twice');
  for (const name of SKILLS) {
    assert.ok(files.includes(`/proj/.opencode/skills/brief2app-${name}/SKILL.md`), name);
    assert.ok(files.includes(`/proj/.opencode/commands/brief2app-${name}.md`), name);
  }
  assert.ok(files.includes('/proj/.opencode/skills/brief2app-build/reference/phases.md'));
  assert.ok(files.includes('/proj/.opencode/skills/brief2app-onboard/reference/steps.md'));
  for (const { file, text } of plan) {
    assert.ok(!SKILL_VAR_PATTERN.test(text), `${file} still has a Claude Code substitution`);
    assert.ok(!text.includes('$ARGUMENTS') || file.includes('/commands/'), `${file}: $ARGUMENTS only in a command`);
    assert.ok(!/\/brief2app:[a-z]/.test(text), `${file}: a Claude Code slash command name`);
    assert.ok(!/brief2app:(?:leadership|customers|research|delivery|review|meta):[a-z]/.test(text), `${file}: a Claude Code agent type`);
    assert.ok(!text.includes('.claude/agents/'), file);
  }
  const phases = plan.find((p) => p.file.endsWith('brief2app-build/reference/phases.md')).text;
  assert.ok(phases.includes('| `<role>` |'), 'the subagent_type table now names the roles');
});

test('renderText inserts paths and option values as they are: $-sequences in them are not replacement patterns', () => {
  const out = sk.renderText('root ${CLAUDE_PLUGIN_ROOT} data ${CLAUDE_PLUGIN_DATA} org ${user_config.orgConfigPath} mode ${user_config.selfImprove}', {
    pluginRoot: '/p/$&/root', dataDir: '/d/$1/$$data', skillsDir: '/s', orgConfigPath: 'https://o.example/$&.yaml', selfImprove: 'on',
  });
  assert.equal(out, "root /p/$&/root data /d/$1/$$data org https://o.example/$&.yaml mode on");
});
