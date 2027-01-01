// The runtime mirror (ADR-036): files added by hand to one CLI's folder reach the other CLI's folder, converted, with a
// provenance line naming the source; a hand-edited copy is never overwritten; deleting the source removes an unedited copy;
// what cannot be converted safely is reported, not written; skills are shared where opencode already reads them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, write, cli } from './helpers.mjs';
import * as prov from '../lib/core/profiles/agent-provenance.mjs';
import * as mirror from '../lib/core/setup/runtimes-sync.mjs';
import { parseFrontmatter } from '../lib/util/frontmatter.mjs';

const read = (f) => fs.readFileSync(f, 'utf8');
const OC_AGENT = '---\ndescription: Reviews.\nmode: subagent\npermissions:\n  - { action: edit, resource: "*", effect: deny }\n  - { action: shell, resource: "*", effect: deny }\n---\nReview it.\n';
const CC_AGENT = '---\nname: planner\ndescription: Plans.\ntools: Read, Grep\n---\nPlan it.\n';
const project = (t) => tmpProject(t);
const run = (root, extra = {}) => mirror.sync({ root, env: {}, ...extra });
const paths = (root) => ({
  ocAgent: (n) => path.join(root, '.opencode', 'agents', `${n}.md`), ccAgent: (n) => path.join(root, '.claude', 'agents', `${n}.md`),
  ocCommand: (n) => path.join(root, '.opencode', 'commands', `${n}.md`), ccCommand: (n) => path.join(root, '.claude', 'commands', `${n}.md`),
  ocSkill: (n) => path.join(root, '.opencode', 'skills', n), ccSkill: (n) => path.join(root, '.claude', 'skills', n),
});

test('an opencode agent added by hand reaches Claude Code with tools derived from its permissions (never broader) and a provenance line naming its source', (t) => {
  const root = project(t);
  const p = paths(root);
  write(p.ocAgent('reviewer'), OC_AGENT);
  const r = run(root);
  assert.deepEqual(r.created.map((x) => [x.file, x.from]), [['.claude/agents/reviewer.md', '.opencode/agents/reviewer.md']]);
  const text = read(p.ccAgent('reviewer'));
  const fm = parseFrontmatter(text).frontmatter;
  assert.ok(!/\bEdit\b|\bWrite\b|\bBash\b/.test(fm.tools), `edit and shell were denied, so ${fm.tools} must not hold them`);
  assert.match(fm.tools, /\bRead\b/);
  const record = prov.read(text);
  assert.deepEqual([record.kind, record.ref], ['mirror', { what: 'agent', from: 'opencode', source: '.opencode/agents/reviewer.md' }]);
  assert.equal(prov.contentHash(text), record.content);
  assert.equal(read(p.ocAgent('reviewer')), OC_AGENT, 'the source is never written to');
  assert.deepEqual(Object.values(run(root)).filter(Array.isArray).flat(), [], 'a second run changes nothing');
});

test('a Claude Code agent added by hand reaches opencode with permissions derived from its tools', (t) => {
  const root = project(t);
  const p = paths(root);
  write(p.ccAgent('planner'), CC_AGENT);
  assert.equal(run(root).created.length, 1);
  const text = read(p.ocAgent('planner'));
  const fm = parseFrontmatter(text).frontmatter;
  assert.equal(fm.mode, 'subagent');
  assert.deepEqual(fm.permissions[0], { action: '*', resource: '*', effect: 'deny' });
  assert.ok(fm.permissions.some((x) => x.action === 'read' && x.effect === 'allow'));
  assert.ok(!fm.permissions.some((x) => x.action === 'edit' && x.effect === 'allow'));
  assert.equal(prov.read(text).ref.from, 'claude-code');
  assert.equal(run(root).created.length, 0);
});

test('a mirrored copy is never mistaken for a source, and `agents status` does not list it as a generated profile', (t) => {
  const root = project(t);
  const p = paths(root);
  write(p.ocAgent('reviewer'), OC_AGENT);
  run(root);
  assert.equal(run(root).created.length, 0, 'the copy in the Claude Code folder is not mirrored back');
  assert.equal(fs.existsSync(p.ocAgent('reviewer')), true);
  const status = cli(root, ['agents', 'status'], { B2A_RUNTIME: 'claude-code' });
  assert.equal(status.code, 0, status.stderr);
  assert.deepEqual(status.json.entries, []);
});

test('a changed source updates an unedited copy; a copy edited by hand is kept, and a conflict is reported when its source changed too', (t) => {
  const root = project(t);
  const p = paths(root);
  write(p.ocAgent('reviewer'), OC_AGENT);
  run(root);
  write(p.ocAgent('reviewer'), OC_AGENT.replace('Review it.', 'Review it twice.'));
  assert.equal(run(root).updated.length, 1);
  assert.match(read(p.ccAgent('reviewer')), /Review it twice\./);

  fs.appendFileSync(p.ccAgent('reviewer'), '\nMy own rule.\n');
  const kept = run(root);
  assert.deepEqual([kept.updated.length, kept.conflicts.length, kept.kept.map((x) => x.file)], [0, 0, ['.claude/agents/reviewer.md']], 'edited, source unchanged: nothing to do');
  write(p.ocAgent('reviewer'), OC_AGENT.replace('Review it.', 'Review it three times.'));
  const conflict = run(root);
  assert.equal(conflict.updated.length, 0);
  assert.match(conflict.conflicts[0].reason, /changed and .claude\/agents\/reviewer\.md was edited by hand/);
  assert.match(read(p.ccAgent('reviewer')), /My own rule\./);
  assert.match(mirror.warningLines({ root, env: {} })[0], /^runtimes: .*edited by hand/);
  fs.rmSync(p.ccAgent('reviewer'));
  assert.equal(run(root).created.length, 1, 'deleting the copy takes the source again');
  assert.match(read(p.ccAgent('reviewer')), /three times/);
});

test('deleting the source removes its copy only while the copy is unedited', (t) => {
  const root = project(t);
  const p = paths(root);
  write(p.ocAgent('a'), OC_AGENT);
  write(p.ocAgent('b'), OC_AGENT);
  run(root);
  fs.appendFileSync(p.ccAgent('b'), '\nedited\n');
  fs.rmSync(p.ocAgent('a'));
  fs.rmSync(p.ocAgent('b'));
  const r = run(root);
  assert.deepEqual([r.removed.map((x) => x.file), r.kept.map((x) => x.file)], [['.claude/agents/a.md'], ['.claude/agents/b.md']]);
  assert.equal(fs.existsSync(p.ccAgent('a')), false);
  assert.equal(fs.existsSync(p.ccAgent('b')), true);
});

test('a file in both folders that is nobody\'s copy is a conflict, reported once and never touched', (t) => {
  const root = project(t);
  const p = paths(root);
  write(p.ocAgent('same'), OC_AGENT);
  write(p.ccAgent('same'), CC_AGENT.replace('planner', 'same'));
  const before = [read(p.ocAgent('same')), read(p.ccAgent('same'))];
  const r = run(root);
  assert.equal(r.conflicts.length, 1);
  assert.match(r.conflicts[0].reason, /both exist and neither is a copy of the other/);
  assert.deepEqual([read(p.ocAgent('same')), read(p.ccAgent('same'))], before);
  assert.equal(r.created.length + r.updated.length + r.removed.length, 0);
});

test('what brief2app generated is left to its own refresh: a provenance line of another kind, and the opencode install\'s files', (t) => {
  const root = project(t);
  const p = paths(root);
  write(p.ccAgent('api-developer'), prov.stamp('---\nname: api-developer\ndescription: d\ntools: Read\n---\nB\n', { kind: 'lane-developer', role: 'api-developer', ref: { run: 'r' }, sources: {} }, { version: '1.0.0' }));
  write(p.ocAgent('installed'), '---\ndescription: Installed.\nmode: subagent\n---\nB\n');
  write(path.join(root, '.opencode', 'brief2app-install.json'), JSON.stringify({ version: 1, files: { 'agents/installed.md': 'x' } }));
  const r = run(root);
  assert.deepEqual([r.created, r.conflicts, r.skipped], [[], [], []]);
  assert.equal(fs.existsSync(p.ocAgent('api-developer')), false);
  assert.equal(fs.existsSync(p.ccAgent('installed')), false);
});

test('a file that cannot be converted safely is not mirrored and the reason is reported; a copy of a source that became unconvertible is removed unless edited', (t) => {
  const root = project(t);
  const p = paths(root);
  write(p.ocAgent('off'), '---\ndescription: Off.\ndisabled: true\n---\nB\n');
  write(p.ccAgent('guarded'), '---\nname: guarded\ndescription: d\nhooks:\n  PreToolUse: []\n---\nB\n');
  const r = run(root);
  assert.deepEqual(r.skipped.map((x) => [x.from, x.reason]), [['.claude/agents/guarded.md', 'its hooks restrict the agent and opencode has no equivalent'], ['.opencode/agents/off.md', 'the agent is disabled in opencode']]);
  assert.match(mirror.summary(r).join('\n'), /not mirrored: \.opencode\/agents\/off\.md \(the agent is disabled in opencode\)/);
  assert.equal(fs.existsSync(p.ccAgent('off')) || fs.existsSync(p.ocAgent('guarded')), false);

  write(p.ocAgent('ok'), OC_AGENT);
  run(root);
  write(p.ocAgent('ok'), '---\ndescription: d\npermissions:\n  - { action: "*", resource: "*", effect: deny }\n---\nB\n');
  const closed = run(root);
  assert.deepEqual([closed.removed.length, fs.existsSync(p.ccAgent('ok'))], [1, false], 'the old copy still had tools the source no longer grants');
  write(p.ocAgent('ok'), OC_AGENT);
  run(root);
  fs.appendFileSync(p.ccAgent('ok'), '\nmine\n');
  write(p.ocAgent('ok'), '---\ndescription: d\npermissions:\n  - { action: "*", resource: "*", effect: deny }\n---\nB\n');
  assert.match(run(root).conflicts[0].reason, /can no longer be mirrored .* was edited/);
});

test('commands are mirrored both ways; a command with a shell block or an @file is not', (t) => {
  const root = project(t);
  const p = paths(root);
  write(p.ocCommand('review'), '---\ndescription: Review it\nmodel: x/y\n---\nReview $ARGUMENTS.\n');
  write(p.ccCommand('deploy'), '---\ndescription: Deploy\nargument-hint: <env>\n---\nDeploy to $1.\n');
  write(p.ccCommand('status'), 'Status: !`git status`\n');
  const r = run(root);
  assert.deepEqual(r.created.map((x) => x.file).sort(), ['.claude/commands/review.md', '.opencode/commands/deploy.md']);
  assert.deepEqual(r.skipped.map((x) => x.from), ['.claude/commands/status.md']);
  assert.match(read(p.ccCommand('review')), /^---\n# brief2app-provenance: .*\ndescription: Review it\n---\nReview \$ARGUMENTS\.\n$/);
  assert.equal(prov.read(read(p.ocCommand('deploy'))).ref.what, 'command');
});

test('skills: opencode reads Claude Code\'s folder itself, so only a skill added to the opencode folder is copied, with its other files', (t) => {
  const root = project(t);
  const p = paths(root);
  write(path.join(p.ccSkill('shared'), 'SKILL.md'), '---\nname: shared\ndescription: s\n---\nShared.\n');
  write(path.join(p.ocSkill('only-oc'), 'SKILL.md'), '---\nname: only-oc\ndescription: o\n---\nBody.\n');
  write(path.join(p.ocSkill('only-oc'), 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n');
  fs.chmodSync(path.join(p.ocSkill('only-oc'), 'scripts', 'run.sh'), 0o755);
  write(path.join(root, '.opencode', 'skills', 'flat.md'), 'A flat skill.\n');
  const r = run(root);
  assert.deepEqual(r.created.map((x) => x.file), ['.claude/skills/only-oc']);
  assert.equal(fs.existsSync(p.ocSkill('shared')), false, 'no second copy of what both CLIs read');
  assert.equal(fs.statSync(path.join(p.ccSkill('only-oc'), 'scripts', 'run.sh')).mode & 0o111, 0o111, 'executables stay executable');
  assert.deepEqual(r.skipped.map((x) => x.from), ['.opencode/skills/flat.md']);
  assert.match(r.skipped[0].reason, /single-file skill/);
  assert.equal(prov.read(read(path.join(p.ccSkill('only-oc'), 'SKILL.md'))).ref.source, '.opencode/skills/only-oc/SKILL.md');
  const again = run(root);
  assert.equal(again.created.length + again.updated.length + again.removed.length + again.conflicts.length, 0, 'idempotent');

  write(path.join(p.ocSkill('only-oc'), 'scripts', 'run.sh'), '#!/bin/sh\necho changed\n');
  fs.rmSync(path.join(p.ocSkill('only-oc'), 'extra.md'), { force: true });
  assert.equal(run(root).updated.length, 1);
  assert.match(read(path.join(p.ccSkill('only-oc'), 'scripts', 'run.sh')), /changed/);
  write(path.join(p.ccSkill('only-oc'), 'mine.md'), 'my own file\n');
  write(path.join(p.ocSkill('only-oc'), 'SKILL.md'), '---\nname: only-oc\ndescription: o2\n---\nBody 2.\n');
  assert.match(run(root).conflicts[0].reason, /was edited by hand/, 'a file added to the copy counts as an edit');
  fs.rmSync(p.ocSkill('only-oc'), { recursive: true });
  const gone = run(root);
  assert.deepEqual([gone.removed.length, gone.kept.length, fs.existsSync(p.ccSkill('only-oc'))], [0, 1, true], 'an edited copy outlives its source');
});

test('skills: when opencode is told not to read Claude Code\'s folder, the Claude Code skills are copied to its own', (t) => {
  const root = project(t);
  const p = paths(root);
  write(path.join(p.ccSkill('shared'), 'SKILL.md'), '---\nname: shared\ndescription: s\n---\nShared.\n');
  assert.equal(run(root).created.length, 0);
  assert.deepEqual(run(root, { env: { OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: '1' } }).created.map((x) => x.file), ['.opencode/skills/shared']);
  assert.deepEqual(run(root, { env: { OPENCODE_DISABLE_CLAUDE_CODE: 'true' } }).created.length, 0, 'already mirrored');
});

test('a skill folder with a symlink is not copied', (t) => {
  const root = project(t);
  const p = paths(root);
  write(path.join(p.ocSkill('linked'), 'SKILL.md'), '---\nname: linked\ndescription: l\n---\nB\n');
  fs.symlinkSync('/etc/hostname', path.join(p.ocSkill('linked'), 'link'));
  const r = run(root);
  assert.match(r.skipped[0].reason, /not a regular file/);
  assert.equal(fs.existsSync(p.ccSkill('linked')), false);
});

test('instruction files: AGENTS.md is the shared one; a CLAUDE.md that does not import it is reported, never edited', (t) => {
  const root = project(t);
  write(path.join(root, 'AGENTS.md'), '# Rules\n');
  assert.deepEqual(run(root).conflicts, [], 'AGENTS.md alone: both CLIs read it');
  write(path.join(root, 'CLAUDE.md'), '# Other rules\n');
  const r = run(root);
  assert.match(r.conflicts[0].reason, /CLAUDE\.md and AGENTS\.md both guide the agents but CLAUDE\.md does not import it/);
  assert.equal(read(path.join(root, 'CLAUDE.md')), '# Other rules\n');
  write(path.join(root, 'CLAUDE.md'), '@AGENTS.md\n\n## Claude Code\nUse plan mode.\n');
  assert.deepEqual(run(root).conflicts, []);
  fs.rmSync(path.join(root, 'CLAUDE.md'));
  fs.symlinkSync('AGENTS.md', path.join(root, 'CLAUDE.md'));
  assert.deepEqual(run(root).conflicts, [], 'a symlink to it counts');
  fs.rmSync(path.join(root, 'CLAUDE.md'));
  write(path.join(root, 'CLAUDE.local.md'), 'mine\n');
  assert.match(run(root).conflicts[0].reason, /CLAUDE\.local\.md/);
});

test('dry run reports what would change and writes nothing; the command prints the same', (t) => {
  const root = project(t);
  const p = paths(root);
  write(p.ocAgent('reviewer'), OC_AGENT);
  const r = run(root, { dryRun: true });
  assert.deepEqual([r.dryRun, r.created.length, fs.existsSync(p.ccAgent('reviewer'))], [true, 1, false]);
  assert.match(mirror.summary(r)[0], /^runtimes: would mirror 1 file for the other CLI \(\.claude\/agents\/reviewer\.md\)/);
  const status = cli(root, ['runtimes', 'status'], { B2A_RUNTIME: 'claude-code' });
  assert.deepEqual([status.code, status.json.created.length, fs.existsSync(p.ccAgent('reviewer'))], [0, 1, false]);
  const synced = cli(root, ['runtimes', 'sync'], { B2A_RUNTIME: 'opencode' });
  assert.deepEqual([synced.code, synced.json.created.length, fs.existsSync(p.ccAgent('reviewer'))], [0, 1, true]);
  assert.match(synced.json.summary[0], /mirrored 1 file/);
  assert.equal(cli(root, ['runtimes', 'nope'], {}).code, 64);
  assert.equal(cli(root, ['runtimes', 'status', '--dry-run'], {}).code, 64);
});

test('the session start of either runtime mirrors; agents.autoRefresh: false only reports; a failure never throws', async (t) => {
  const root = project(t);
  const p = paths(root);
  const { sessionStart } = await import('../lib/core/setup/session-start.mjs');
  write(p.ocAgent('reviewer'), OC_AGENT);
  const off = await sessionStart({ root, env: {}, config: { agents: { autoRefresh: false } } });
  assert.match(off.warnings.join('\n'), /would mirror 1 file/);
  assert.equal(fs.existsSync(p.ccAgent('reviewer')), false);
  const on = await sessionStart({ root, env: { B2A_RUNTIME: 'claude-code' } });
  assert.match(on.warnings.join('\n'), /runtimes: mirrored 1 file for the other CLI/);
  assert.equal(fs.existsSync(p.ccAgent('reviewer')), true);
  write(p.ocAgent('reviewer'), OC_AGENT.replace('Review it.', 'x'));
  assert.match((await (await import('../lib/runtime/opencode-plugin.mjs')).syncGeneratedAgents(root)).join('\n'), /updated 1 mirrored file/);
  assert.match(mirror.sessionStart({ root: null, env: {} }).warnings[0], /could not mirror/);
  assert.match(mirror.warningLines({ root: null, env: {} })[0], /could not check/);
});
