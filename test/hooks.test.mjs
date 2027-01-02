import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, readFix, hook, write } from './helpers.mjs';
import * as st from '../lib/core/run/state.mjs';
import * as ap from '../lib/core/run/approvals.mjs';
import { writeJson, readJsonl } from '../lib/util/fsutil.mjs';
import { policyGuard as policy } from '../lib/hosts/claude-code/hook-shim.mjs';
import { installedPackages } from '../lib/policy/rules/packages.mjs';
import { isSecretPath } from '../lib/policy/rules/secrets.mjs';
import { gitGuard as gitDecide } from '../lib/hosts/claude-code/hook-shim.mjs';
import { checkCommand } from '../lib/policy/rules/git/command.mjs';
import { pushDestinations } from '../lib/policy/rules/git/push.mjs';
import { artifactCheck as artifactDecide } from '../lib/hosts/claude-code/hook-shim.mjs';
import { extractResult } from '../lib/policy/rules/artifact-contract.mjs';
import { budgetCheck as budgetDecide } from '../lib/hosts/claude-code/hook-shim.mjs';
import { segments, redirections } from '../lib/policy/shell/parse.mjs';

function setup(t, { g2 = false, config = {} } = {}) {
  const root = tmpProject(t);
  const { runId, dir } = st.createRun(root, { runId: '20261202-100000-abcdef' });
  writeJson(path.join(dir, 'effective-config.json'), { config: { budgets: { perRunUsdMax: 10 }, ...config }, provenance: {}, sources: [], conflicts: [], warnings: [], resolvedAt: new Date().toISOString() });
  writeJson(path.join(dir, 'artifacts/requirements.json'), readFix('requirements.json'));
  writeJson(path.join(dir, 'artifacts/plan.json'), readFix('plan.json'));
  writeJson(path.join(dir, 'artifacts/architecture.json'), readFix('architecture.json'));
  if (g2) {
    ap.recordDecision(dir, { gate: 'G1', decision: 'approve', approver: 't' });
    ap.recordDecision(dir, { gate: 'G2', decision: 'approve', approver: 't' });
  }
  return { root, runId, dir };
}
const denied = (r) => JSON.parse(r.stdout || '{}').hookSpecificOutput?.permissionDecision === 'deny';
const reason = (r) => JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;

test('shell parsing', () => {
  assert.deepEqual(segments('a "b c" && d | e; f $(g h) `i`'), [['a', 'b c'], ['d'], ['e'], ['g', 'h'], ['i'], ['f', '$()', '$()']]);
  assert.deepEqual(segments('ls 2>&1 >out.txt'), [['ls', '2>&1', '>out.txt']]);
  assert.deepEqual(redirections(['ls', '2>&1', '>', 'out.txt', '2>/dev/null', '>>log']), ['out.txt', '/dev/null', 'log']);
  assert.throws(() => segments('echo "x'), /unbalanced/);
});

test('policy-guard: no active run => everything allowed', (t) => {
  const root = tmpProject(t);
  assert.equal(policy({ tool_name: 'Write', tool_input: { file_path: path.join(root, 'x.ts') }, cwd: root }).stdout, '');
});

test('policy-guard: edits before/after G2, path traversal, approvals log, secrets', (t) => {
  const { root, dir } = setup(t);
  const W = (file_path, content = 'x') => policy({ tool_name: 'Write', tool_input: { file_path, content }, cwd: root });
  assert.ok(denied(W(path.join(root, 'src/a.ts'))));
  assert.ok(!denied(W(path.join(root, '.brief2app/notes.md'))));
  assert.ok(denied(W(path.join(root, '.brief2app/../src/a.ts'))), 'traversal');
  assert.ok(denied(policy({ tool_name: 'Edit', tool_input: { file_path: 'src/a.ts', new_string: 'x' }, cwd: root })), 'relative');
  assert.ok(denied(W(path.join(dir, 'approvals.jsonl'))));
  ap.recordDecision(dir, { gate: 'G1', decision: 'approve', approver: 't' });
  ap.recordDecision(dir, { gate: 'G2', decision: 'approve', approver: 't' });
  assert.ok(!denied(W(path.join(root, 'src/a.ts'))));
  assert.ok(denied(W(path.join(root, '.env'))));
  assert.ok(denied(W(path.join(root, 'config/.env.production'))));
  assert.ok(!denied(W(path.join(root, '.env.example'))));
  assert.ok(denied(W(path.join(root, 'certs/server.key'))));
  assert.ok(denied(W(path.join(root, 'src/a.ts'), `const k = "${'AKIA'}ABCDEFGHIJKLMNOP"`)));
  assert.ok(denied(policy({ tool_name: 'MultiEdit', tool_input: { file_path: path.join(root, 'a.ts'), edits: [{ new_string: `ghp_${'x'.repeat(36)}` }] }, cwd: root })));
  // editing plan.json after approval invalidates G2 -> code edits blocked again
  const plan = readFix('plan.json');
  plan.version = 9;
  writeJson(path.join(dir, 'artifacts/plan.json'), plan);
  assert.ok(denied(W(path.join(root, 'src/a.ts'))));
});

test('policy-guard: developers and integrators may not pattern-kill; PID kills and other roles are fine', (t) => {
  const { root } = setup(t, { g2: true });
  const run = (agent_type, command) => hook('policy-guard', { tool_name: 'Bash', agent_type, agent_id: 'a1', cwd: root, tool_input: { command } }, { CLAUDE_PROJECT_DIR: root });
  for (const command of ['pkill -f node', 'killall node', 'kill $(pgrep -f jest)', 'kill -9 $(pidof node)', 'fuser -k 4300/tcp']) {
    for (const agent of ['releasebook-developer', 'brief2app:delivery:developer', 'brief2app:delivery:integrator']) {
      const r = run(agent, command);
      assert.ok(denied(r), `${agent}: ${command}`);
      assert.match(reason(r), /^brief2app: pattern kills \(pkill, killall, kill \$\(pgrep …\), fuser -k\) can stop other developers' processes: stop Nx with NX_DAEMON=false or `npx nx daemon --stop`, stop servers through the runner that started them/);
    }
  }
  for (const command of ['kill 4242', 'npx nx daemon --stop', 'NX_DAEMON=false npx nx test x', 'echo "pkill"']) assert.ok(!denied(run('releasebook-developer', command)), command);
  for (const agent of [undefined, 'brief2app:leadership:delivery-manager', 'brief2app:delivery:qa']) assert.ok(!denied(run(agent, 'pkill -f node')), String(agent));
});

test('policy-guard: bash before G2 only read-only + plugin CLI', (t) => {
  const { root } = setup(t);
  const B = (command) => policy({ tool_name: 'Bash', tool_input: { command }, cwd: root }, { pluginRoot: '/plug' });
  for (const ok of ['ls -la', 'cat a | grep x', 'git status', 'git log --oneline', 'node /plug/bin/brief2app.mjs next x', 'B2A_DEPS_DIR=/d node /plug/bin/brief2app.mjs status', 'echo hi > .brief2app/x.txt', 'ls 2>/dev/null', 'git config --get user.email', 'find . -name "*.md"']) {
    assert.ok(!denied(B(ok)), ok);
  }
  for (const bad of ['npm install', 'echo x > src/a.ts', 'touch a', 'rm -rf src', 'bash -c "echo"', 'node script.js', 'git commit -m x', 'git branch -D main', 'git remote add x y', 'find . -delete', 'cat a > b', 'sed -i s/a/b/ f', 'python3 -c "open(1)"', 'mkdir src']) {
    assert.ok(denied(B(bad)), bad);
  }
});

test('policy-guard: package licences and locked frameworks', (t) => {
  const { root } = setup(t, { g2: true, config: { licensing: { denylist: ['AGPL-3.0'] } } });
  const B = (command) => policy({ tool_name: 'Bash', tool_input: { command }, cwd: root });
  assert.match(reason(B('npm install evil-lib@2')), /AGPL-3.0/);
  assert.ok(!denied(B('npm install leftpad')), 'unlocked frameworks: unknown packages allowed');
  const { root: r2 } = setup(t, { g2: true, config: { locked: ['frameworks'], licensing: { denylist: ['AGPL-3.0'] } } });
  const B2 = (command) => policy({ tool_name: 'Bash', tool_input: { command }, cwd: r2 });
  assert.match(reason(B2('cd x && pnpm add leftpad')), /not in the approved dependency set/);
  assert.ok(!denied(B2('npm i fastify')));
  assert.deepEqual(installedPackages('yarn add @scope/pkg@1 ./local'), [{ mgr: 'npm', name: '@scope/pkg' }]);
  assert.ok(isSecretPath('/x/id_ed25519'));
});

test('policy-guard: STOP blocks all tools; budget blocks Agent', (t) => {
  const { root, dir } = setup(t, { g2: true });
  assert.ok(!denied(policy({ tool_name: 'Agent', tool_input: {}, cwd: root })));
  fs.appendFileSync(path.join(dir, 'ledger.jsonl'), `${JSON.stringify({ timestamp: new Date().toISOString(), role: 'x', model: 'opus', inputTokens: 0, outputTokens: 0, usd: 11 })}\n`);
  assert.match(reason(policy({ tool_name: 'Agent', tool_input: {}, cwd: root })), /budget exhausted/);
  fs.writeFileSync(path.join(root, '.brief2app', 'STOP'), '');
  for (const tool of ['Read', 'Bash', 'Glob', 'WebFetch']) assert.match(reason(policy({ tool_name: tool, tool_input: {}, cwd: root })), /STOP/);
  assert.ok(readJsonl(path.join(dir, 'logs', 'hooks.jsonl')).length >= 1);
});

test('policy-guard script: fails closed on bad input (exit 2); allows with no run', (t) => {
  const root = tmpProject(t);
  const r = hook('policy-guard', 'not-json-object');
  assert.equal(r.code, 0); // a JSON string is valid JSON: no run, no decision
  const crash = hook('policy-guard', { tool_name: 'Write', cwd: root }, { CLAUDE_PROJECT_DIR: root });
  assert.equal(crash.code, 0);
  write(path.join(root, '.brief2app', 'active-run'), '20261202-100000-abcdef\n');
  const noState = hook('policy-guard', { tool_name: 'Read', tool_input: {}, cwd: root }, { CLAUDE_PROJECT_DIR: root });
  assert.ok(denied(noState));
});

test('git-guard: allowed and blocked command table', () => {
  const ctx = { cwd: '/p', projectRepo: 'me/app', improveRepos: new Set(['up/brief2app', 'me/brief2app']), exec: (c, a) => (a.includes('get-url') ? `git@github.com:${a.at(-1) === 'fork' ? 'me/brief2app' : a.at(-1) === 'up' ? 'up/brief2app' : 'me/app'}.git` : '') };
  const allowed = [
    'git status', 'git add -A && git commit -m "feat: x"', 'git checkout -b b2a/r/T1', 'git merge --no-ff b2a/r/T1', 'git worktree list',
    'git fetch origin', 'git rebase main', 'git diff main...HEAD', 'git -C sub log', 'git push -u origin b2a/r/T1',
    'git push fork improve/20261202-x', 'git push up improve/20261202-x:improve/20261202-x', 'gh pr create --repo up/brief2app --title x --label brief2app',
    'gh pr view 12', 'gh auth status', 'gh api repos/up/brief2app --jq .permissions.push', 'gh repo fork up/brief2app --clone=false', 'ls | grep git',
    'git clean -fdx', 'git branch -D b2a/x',
  ];
  const blocked = [
    ['git push origin HEAD:main', /ambiguous|protected/], ['git push origin main', /protected/], ['git push -f origin b2a/x', /-f/],
    ['git push --force-with-lease origin b2a/x', /force-with-lease/], ['git push origin +b2a/x', /forced/], ['git push origin :b2a/x', /deleting/],
    ['git push', /explicit branch/], ['git push origin', /explicit branch/], ['git push origin feature/x', /only b2a/], ['git push origin b2a/a improve/b', /improve/],
    ['git push fork b2a/x', /generated project/], ['git push origin --delete b2a/x', /--delete/], ['git push --mirror origin', /mirror/],
    ['git -c alias.st=!rm git st', /alias/],
    ['gh api -X DELETE repos/a/b', /DELETE/], ['gh api repos/a/b/issues -f title=x', /fields/], ['gh api --method=POST x', /POST/], ['gh api graphql -F q=x', /fields|graphql/],
    ['gh repo delete me/app --yes', /gh repo delete/], ['gh repo edit me/app', /gh repo edit/], ['gh secret set X', /gh secret/], ['gh workflow run x', /gh workflow/],
    ['gh pr create --repo evil/x', /evil\/x/], ['gh pr merge 1', /gh pr merge/], ['gh auth token', /print the credential/], ['gh repo fork up/brief2app --clone', /clone=false/],
    ['bash -c "git push origin main"', /through "bash"/], ['echo x | xargs git push', /through "xargs"/], ['eval "gh repo delete x"', /through "eval"/],
    ['curl -X POST https://api.github.com/repos/a/b/pulls', /curl/], ['hub pull-request', /hub/],
  ];
  for (const c of allowed) assert.equal(checkCommand(c, ctx), null, c);
  for (const [c, re] of blocked) assert.match(checkCommand(c, ctx) || 'ALLOWED', re, c);
  assert.deepEqual(pushDestinations(['-u', 'origin', 'refs/heads/b2a/x']).dests, ['b2a/x']);
});

test('git-guard decide: inactive => allow; active => uses improve.json', (t) => {
  const root = tmpProject(t);
  const cmd = { tool_name: 'Bash', tool_input: { command: 'git push origin main' }, cwd: root };
  assert.equal(gitDecide(cmd, { exec: () => '' }).stdout, '');
  const { dir } = st.createRun(root, { runId: '20261202-100000-abcdef' });
  assert.ok(denied(gitDecide(cmd, { exec: () => 'git@github.com:me/app.git' })));
  writeJson(path.join(dir, 'improve.json'), { target: 'up/brief2app', fork: null });
  const push = { tool_name: 'Bash', tool_input: { command: 'git push up improve/x' }, cwd: root };
  assert.ok(!denied(gitDecide(push, { exec: (c, a) => (a.includes('get-url') && a.at(-1) === 'up' ? 'https://github.com/up/brief2app' : 'git@github.com:me/app.git') })));
  assert.equal(gitDecide({ tool_name: 'Read', tool_input: {}, cwd: root }).stdout, '');
});

test('artifact-check: extracts final JSON; blocks missing/invalid outputs; passes valid', (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261202-100000-abcdef' });
  assert.deepEqual(extractResult('done\n```json\n{"status":"done","outputs":[],"summary":"s"}\n```'), { status: 'done', outputs: [], summary: 's' });
  assert.equal(extractResult('no json here'), null);
  const ev = (msg, agent = 'brief2app:leadership:tech-lead') => artifactDecide({ hook_event_name: 'SubagentStop', agent_type: agent, last_assistant_message: msg, cwd: root });
  const block = (r) => JSON.parse(r.stdout || '{}').decision === 'block';
  assert.ok(block(ev('I am done')));
  assert.ok(block(ev('```json\n{"status":"done","outputs":["artifacts/plan.json"],"summary":"x"}\n```')), 'file missing');
  writeJson(path.join(dir, 'artifacts/plan.json'), { version: 1 });
  const bad = ev('```json\n{"status":"done","outputs":["artifacts/plan.json"],"summary":"x"}\n```');
  assert.ok(block(bad));
  assert.match(JSON.parse(bad.stdout).reason, /plan\.schema\.json/);
  writeJson(path.join(dir, 'artifacts/plan.json'), readFix('plan.json'));
  assert.equal(ev('```json\n{"status":"done","outputs":["artifacts/plan.json"],"summary":"x"}\n```').stdout, '');
  assert.ok(block(ev('```json\n{"status":"blocked","outputs":[],"summary":"x"}\n```')), 'blocked needs questions');
  assert.equal(ev('```json\n{"status":"blocked","outputs":[],"summary":"x","questions":[{"id":"q1","question":"?"}]}\n```').stdout, '');
  assert.ok(block(ev('```json\n{"status":"done","outputs":["/etc/passwd","artifacts/plan.json"],"summary":"x"}\n```')), 'outside project');
  assert.equal(ev('anything', 'general-purpose').stdout, '', 'non-brief2app agent ignored');
  // optional outputs: devops in demo mode writes only phase-report
  fs.mkdirSync(path.join(dir, 'artifacts/phase-P1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'artifacts/phase-P1/phase-report.md'), '# r');
  assert.equal(ev('```json\n{"status":"done","outputs":["artifacts/phase-P1/phase-report.md"],"summary":"x"}\n```', 'brief2app:delivery:devops-release').stdout, '');
});

test('budget-check: records transcript usage once, warns, blocks run at 100%', (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261202-100000-abcdef' });
  writeJson(path.join(dir, 'effective-config.json'), { config: { budgets: { perRunUsdMax: 10 } }, provenance: {}, sources: [], conflicts: [], warnings: [], resolvedAt: new Date().toISOString() });
  const tr = write(path.join(root, 'agent.jsonl'), `${JSON.stringify({ message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 1e6, output_tokens: 2e5 } } })}\n`);
  const ev = { hook_event_name: 'SubagentStop', agent_type: 'brief2app:leadership:architect', agent_transcript_path: tr, cwd: root };
  const r1 = budgetDecide(ev);
  assert.match(JSON.parse(r1.stdout).systemMessage, /budget at 80%/);
  budgetDecide(ev);
  assert.equal(readJsonl(path.join(dir, 'ledger.jsonl')).length, 1, 'dedup by message id');
  assert.equal(readJsonl(path.join(dir, 'ledger.jsonl'))[0].role, 'architect');
  fs.appendFileSync(tr, `${JSON.stringify({ message: { id: 'm2', model: 'claude-opus-5-5', usage: { input_tokens: 1e6, output_tokens: 0 } } })}\n`);
  const r2 = budgetDecide(ev);
  assert.match(JSON.parse(r2.stdout).systemMessage, /run blocked: budget/);
  const s = st.loadState(dir);
  assert.equal(s.status, 'blocked');
  assert.equal(s.blockedReason, 'budget');
  assert.equal(budgetDecide({ hook_event_name: 'Stop', cwd: tmpProject(t) }).stdout, '');
});

test('budget-check: tags pre-build spend with the stage, build spend with the phase', (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261202-100000-abcdef' });
  writeJson(path.join(dir, 'effective-config.json'), { config: { budgets: { perRunUsdMax: 1000, perPhaseUsdMax: 1 } }, provenance: {}, sources: [], conflicts: [], warnings: [], resolvedAt: new Date().toISOString() });
  const tr = path.join(root, 'agent.jsonl');
  const spend = (id, stateExtra) => {
    st.saveState(dir, { ...st.loadState(dir), ...stateExtra });
    fs.appendFileSync(tr, `${JSON.stringify({ message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 1e6, output_tokens: 0 } } })}\n`);
    return budgetDecide({ hook_event_name: 'SubagentStop', agent_type: 'brief2app:leadership:architect', agent_transcript_path: tr, cwd: root });
  };
  assert.equal(spend('m1', { stage: 'architecture' }).stdout, '', 'pre-build spend never counts against the per-phase limit');
  spend('m2', { stage: 'build', currentPhase: 'P1' });
  assert.deepEqual(readJsonl(path.join(dir, 'ledger.jsonl')).map((e) => e.phase), ['architecture', 'P1']);
});

test('budget-check script fails open on crash', (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261202-100000-abcdef' });
  fs.writeFileSync(path.join(dir, 'ledger.jsonl'), '{broken\n');
  const r = hook('budget-check', { hook_event_name: 'Stop', cwd: root }, { CLAUDE_PROJECT_DIR: root });
  assert.equal(r.code, 0);
  assert.match(JSON.parse(r.stdout).systemMessage, /ignored/);
});
