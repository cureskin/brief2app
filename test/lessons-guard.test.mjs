import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readFix, tmpProject } from './helpers.mjs';
import * as st from '../lib/core/run/state.mjs';
import * as ap from '../lib/core/run/approvals.mjs';
import { writeJson } from '../lib/util/fsutil.mjs';
import { policyGuard as decide } from '../lib/hosts/claude-code/hook-shim.mjs';
import { bashReason, editReason } from '../lib/policy/rules/lessons.mjs';

function setup(t) {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261231-100000-abcdef' });
  writeJson(path.join(dir, 'effective-config.json'), { config: {}, provenance: {}, sources: [], conflicts: [], warnings: [], resolvedAt: new Date().toISOString() });
  writeJson(path.join(dir, 'artifacts/requirements.json'), readFix('requirements.json'));
  writeJson(path.join(dir, 'artifacts/plan.json'), readFix('plan.json'));
  writeJson(path.join(dir, 'artifacts/architecture.json'), readFix('architecture.json'));
  ap.recordDecision(dir, { gate: 'G1', decision: 'approve', approver: 't' });
  ap.recordDecision(dir, { gate: 'G2', decision: 'approve', approver: 't' });
  return root;
}
const verdict = (r) => JSON.parse(r.stdout || '{}').hookSpecificOutput?.permissionDecisionReason ?? null;
const edit = (root, file, agent_type, tool_name = 'Write') => verdict(decide({ tool_name, tool_input: { file_path: file, content: 'x' }, cwd: root, agent_type }));
const bash = (root, command, agent_type) => verdict(decide({ tool_name: 'Bash', tool_input: { command }, cwd: root, agent_type }));

test('policy-guard: no agent edits the lessons files with a file tool', (t) => {
  const root = setup(t);
  const file = path.join(root, '.brief2app', 'lessons', 'developer.json');
  for (const agent of [undefined, 'developer', 'brief2app:delivery:developer', 'api-developer', 'brief2app:review:code-reviewer']) {
    assert.match(edit(root, file, agent), /lessons are written only by "brief2app lessons add\|remove"/, String(agent));
  }
  assert.match(edit(root, path.join(root, '.brief2app', 'lessons', 'new', '..', 'x.json'), 'developer', 'Edit'), /lessons are written only/);
  assert.equal(edit(root, path.join(root, '.brief2app', 'runs', 'x.md'), 'developer'), null, 'other .brief2app files are as before');
});

test('policy-guard: a developer agent never edits an agent profile in any runtime folder; others are not stopped by this rule', (t) => {
  const root = setup(t);
  for (const dir of ['.claude/agents', '.opencode/agents', '.brief2app/agents']) {
    const file = path.join(root, dir, 'api-developer.md');
    for (const agent of ['developer', 'brief2app:delivery:migration-developer', 'api-developer']) assert.match(edit(root, file, agent), /developer agents never edit agent profiles/, `${dir} ${agent}`);
    assert.equal(edit(root, file, undefined), null, `${dir}: the orchestrator may edit "Your repo"`);
    assert.equal(edit(root, file, 'integrator'), null, `${dir}: not a developer role`);
  }
  assert.equal(edit(root, path.join(root, 'src', 'x.ts'), 'developer'), null);
});

test('policy-guard: shell writes to lessons files and profiles are refused, reads and the lessons CLI are allowed', (t) => {
  const root = setup(t);
  const lessonsFile = '.brief2app/lessons/developer.json';
  const profile = '.claude/agents/api-developer.md';
  for (const cmd of [`echo '{}' > ${lessonsFile}`, `tee ${lessonsFile} < in.json`, `cp x ${lessonsFile}`, `mv x ${lessonsFile}`, `rm ${lessonsFile}`, `sed -i s/a/b/ ${lessonsFile}`,
    `node -e "require('fs').writeFileSync('${lessonsFile}','x')"`, `python3 -c "open('.brief2app/lessons/developer.json','w')"`, `dd if=x of=${lessonsFile}`]) {
    assert.match(bash(root, cmd, 'developer'), /lessons are written only|blocked/, cmd);
  }
  for (const cmd of [`echo x >> ${profile}`, `sed -i s/a/b/ ${profile}`, `cp x ${profile}`, `python3 -c "open('.claude/agents/x.md','w')"`]) {
    assert.match(bash(root, cmd, 'api-developer'), /developer agents never edit agent profiles/, cmd);
    assert.equal(bash(root, cmd, undefined), null, `${cmd}: the orchestrator`);
  }
  for (const cmd of [`cat ${lessonsFile}`, `grep -n a ${lessonsFile}`, `sed -n 1p ${profile}`, 'sed -i s/a/b/ src/x.ts', 'echo hi > /dev/null', 'cp a b', `R/bin/b2a lessons show developer`]) {
    assert.equal(bash(root, cmd, 'developer'), null, cmd);
  }
});

test('policy-guard: a developer agent adds and removes lessons only for its own role', (t) => {
  const root = setup(t);
  const add = (role, agent, extra = '') => bash(root, `/run/bin/b2a lessons add ${extra}${role} --lesson "Run tsc on test files too." --evidence finding:F-1`, agent);
  assert.equal(add('api-developer', 'api-developer'), null);
  assert.equal(add('developer', 'brief2app:delivery:developer'), null);
  assert.equal(add('migration-developer', 'brief2app:delivery:migration-developer'), null);
  assert.match(add('web-developer', 'api-developer'), /records lessons only for its own role \(api-developer\)/);
  assert.match(add('developer', 'api-developer'), /only for its own role/);
  assert.match(add('web-developer', 'api-developer', '--lesson "x" '), /only for its own role/);
  assert.equal(add('web-developer', undefined), null, 'the orchestrator or a human may record for any role');
  assert.equal(add('web-developer', 'code-reviewer'), null, 'not a developer role: the CLI still validates');
  assert.match(bash(root, '/run/bin/b2a lessons remove web-developer L-12345678', 'api-developer'), /only for its own role/);
  assert.match(bash(root, 'node /plugin/bin/brief2app.mjs lessons add web-developer --lesson "x" --evidence finding:F-1', 'api-developer'), /only for its own role/);
  assert.equal(bash(root, '/run/bin/b2a lessons show web-developer', 'api-developer'), null);
  assert.equal(bash(root, '/run/bin/b2a lessons list', 'api-developer'), null);
});

test('lessons-guard: reasons are pure (no run needed) and resolve relative paths against the working directory', (t) => {
  const root = tmpProject(t);
  const ctx = { root, cwd: path.join(root, 'sub'), agentType: 'developer', env: {} };
  assert.match(editReason(['../.brief2app/lessons/developer.json'], ctx), /blocked/);
  assert.equal(editReason(['x.ts'], ctx), null);
  assert.match(bashReason('echo x > ../.brief2app/lessons/developer.json', ctx), /redirection/);
  assert.equal(bashReason('echo ok', ctx), null);
});

test('policy-guard: a symlink to a protected folder or to a folder above it does not open it', (t) => {
  const root = setup(t);
  fs.mkdirSync(path.join(root, '.claude', 'agents'), { recursive: true });
  fs.mkdirSync(path.join(root, '.brief2app', 'lessons'), { recursive: true });
  fs.mkdirSync(path.join(root, 'elsewhere'));
  fs.symlinkSync('.claude', path.join(root, 'viaClaude'));
  fs.symlinkSync('.brief2app', path.join(root, 'viaB2a'));
  fs.symlinkSync('elsewhere', path.join(root, 'viaElsewhere'));
  assert.match(edit(root, path.join(root, 'viaClaude', 'agents', 'api-developer.md'), 'api-developer'), /developer agents never edit agent profiles/);
  assert.match(edit(root, path.join(root, 'viaB2a', 'lessons', 'developer.json'), undefined), /lessons are written only/);
  assert.match(bash(root, 'echo x > viaClaude/agents/api-developer.md', 'api-developer'), /developer agents never edit agent profiles/);
  assert.match(bash(root, 'rm viaB2a/lessons/developer.json', 'developer'), /lessons are written only/);
  assert.equal(edit(root, path.join(root, 'viaElsewhere', 'x.ts'), 'api-developer'), null, 'a link to an unrelated folder is allowed');
  assert.match(bash(root, 'ln -s .claude other', 'api-developer'), /holds a protected path/, 'the alias is refused when it is made');
  assert.equal(bash(root, 'ln -s src other', 'api-developer'), null);
});

test('policy-guard: the brief2app, b2a and node forms of the lessons command are all checked', (t) => {
  const root = setup(t);
  for (const cli of ['brief2app', '/usr/local/bin/brief2app', 'b2a', 'node /p/bin/brief2app.mjs']) {
    assert.match(bash(root, `${cli} lessons remove web-developer L-12345678`, 'api-developer'), /only for its own role/, cli);
    assert.equal(bash(root, `${cli} lessons remove api-developer L-12345678`, 'api-developer'), null, cli);
    assert.match(bash(root, `${cli} lessons ack api-developer`, 'api-developer'), /never acknowledges/, cli);
    assert.equal(bash(root, `${cli} lessons ack api-developer`, undefined), null, `${cli}: a person or the orchestrator may acknowledge`);
  }
});

test('policy-guard: a cd, pushd or env -C in the same command moves the relative targets with it', (t) => {
  const root = setup(t);
  fs.mkdirSync(path.join(root, '.claude', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(root, '.claude', 'agents', 'web-developer.md'), 'x');
  for (const cmd of ['cd .claude/agents && printf changed > api-developer.md', 'cd .claude/agents && rm api-developer.md', 'cd .claude/agents && sed -i s/a/b/ api-developer.md',
    'cd .claude && cd agents && echo x > api-developer.md', 'pushd .claude/agents; tee api-developer.md < in', 'env -C .claude/agents rm api-developer.md', 'env --chdir=.claude/agents cp x api-developer.md',
    'cd "$DIR" && echo x > api-developer.md', 'cd - && rm web-developer.md', 'cd .claude/agents; popd; rm web-developer.md']) {
    assert.match(bash(root, cmd, 'api-developer'), /developer agents never edit agent profiles|blocked/, cmd);
  }
  assert.match(bash(root, 'cd .brief2app/lessons && printf x > developer.json', 'developer'), /lessons are written only/);
  for (const cmd of ['cd src && rm x.js', 'cd src && echo x > api-developer.md.bak', 'cd .claude/agents && ls', 'cd "$DIR" && rm x.js', 'env -C src rm x.js', 'cd .claude/agents && cat web-developer.md']) {
    assert.equal(bash(root, cmd, 'api-developer'), null, cmd);
  }
  assert.equal(bash(root, 'cd .claude/agents && rm api-developer.md', undefined), null, 'the orchestrator edits profiles');
});

test('policy-guard: every earlier directory stays a candidate for each later cd', (t) => {
  const root = setup(t);
  for (const cmd of ['cd src && cd deeper && cd ../../.claude/agents && printf changed > api-developer.md', 'cd a && cd b && cd c && cd ../../../.claude/agents && rm api-developer.md',
    'cd src; cd deeper; cd ../../.brief2app/lessons; tee developer.json < in']) {
    assert.match(bash(root, cmd, 'api-developer'), /developer agents never edit agent profiles|lessons are written only/, cmd);
  }
  const many = `${Array.from({ length: 12 }, (_, i) => `cd d${i} && cd e${i}`).join(' && ')} && rm api-developer.md`;
  assert.match(bash(root, many, 'api-developer'), /blocked/, 'too many candidates fall back to the name check');
  assert.equal(bash(root, 'cd src && cd deeper && cd ../../lib && rm x.js', 'api-developer'), null);
});

test('policy-guard: env -C and --chdir count when a folder that holds a protected path is removed', (t) => {
  const root = setup(t);
  for (const cmd of ['env -C lib rm -rf ../.brief2app', 'env --chdir=lib rm -rf ../.claude', 'env -C lib mv ../.brief2app ../x', 'cd src && env -C lib rm -rf ../../.brief2app']) {
    assert.match(bash(root, cmd, 'api-developer'), /holds a protected path/, cmd);
  }
  assert.equal(bash(root, 'env -C lib rm -rf ../dist', 'api-developer'), null);
  assert.equal(bash(root, 'env -C lib rm -rf build', 'api-developer'), null);
});

test('policy-guard: deleting, moving or linking a folder that holds a protected path is refused', (t) => {
  const root = setup(t);
  for (const cmd of ['rm -rf .claude', 'rm -rf .opencode', 'rm -rf .brief2app', 'rm -rf ./.brief2app/', 'rmdir .claude', 'mv .brief2app x', 'mv -t out .brief2app', 'rm -rf .', 'rm -rf -- .claude', 'rm -rf dist .claude']) {
    assert.match(bash(root, cmd, 'api-developer'), /holds a protected path|blocked/, cmd);
  }
  assert.match(bash(root, 'rm -rf .brief2app', undefined), /holds a protected path/, 'the lessons folder is protected for every agent');
  assert.equal(bash(root, 'rm -rf .claude', undefined), null, 'the orchestrator owns the profile folders');
  for (const cmd of ['rm -rf dist', 'rm -rf .brief2app/runs/x', 'mv a b', 'mv -t out a', 'cp -r .claude backup', 'cat .claude/agents/x.md', 'rm -rf node_modules .next', 'mv src/x.ts src/y.ts']) {
    assert.equal(bash(root, cmd, 'api-developer'), null, cmd);
  }
});

test('policy-guard: inline interpreter code is checked for perl, ruby and combined flags as for node', (t) => {
  const root = setup(t);
  for (const cmd of [`perl -e 'open(F, ">.claude/agents/api-developer.md"); print F "x"'`, `perl -pe 's/a/b/' .claude/agents/api-developer.md -e x`, `perl -lne 'print' -E 'open F, ">.claude/agents/a.md"'`,
    `ruby -e "File.write('.claude/agents/api-developer.md', 'x')"`, `node -p "require('fs').writeFileSync('.claude/agents/a.md','x')"`]) {
    assert.match(bash(root, cmd, 'api-developer'), /inline code touching agent profiles is blocked/, cmd);
  }
  assert.match(bash(root, `perl -e 'open(F, ">.brief2app/lessons/developer.json")'`, 'developer'), /inline code touching the lessons files/);
  assert.equal(bash(root, `perl -e 'print 1'`, 'api-developer'), null);
  assert.equal(bash(root, `perl -e 'open(F, ">.claude/agents/api-developer.md")'`, undefined), null, 'the orchestrator');
});
