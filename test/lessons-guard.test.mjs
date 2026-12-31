import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFix, tmpProject } from './helpers.mjs';
import * as st from '../lib/state.mjs';
import * as ap from '../lib/approvals.mjs';
import { writeJson } from '../lib/fsutil.mjs';
import { decide } from '../hooks/scripts/policy-guard.mjs';
import { bashReason, editReason } from '../hooks/scripts/lessons-guard.mjs';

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
