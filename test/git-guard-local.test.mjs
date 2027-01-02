import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCommand } from '../lib/policy/rules/git/command.mjs';
import { checkConfigRead } from '../lib/policy/rules/git/config.mjs';
import { gitExecCommands } from '../lib/policy/rules/git/local-denylist.mjs';

// Human decision 2026-12-06 "All local, guard pushes": local git is allowed, a denylist stays.
const noKey = () => { const e = new Error('no such key'); e.status = 1; throw e; };
const execWith = (aliases = {}) => (cmd, args) => {
  if (args.includes('get-url')) return 'https://github.com/acme/app.git';
  const key = args.at(-1);
  if (args.includes('config') && key.startsWith('alias.')) return aliases[key.slice(6)] ?? noKey();
  return '';
};
const ctx = { cwd: '/w', projectRepo: 'acme/app', improveRepos: new Set(), exec: execWith() };

test('git-guard local: read-only and local git commands are allowed', () => {
  for (const ok of [
    'git grep -n checkCommand', 'git reflog', 'git reflog show b2a/r/T1', 'git reflog list', 'git merge-base main HEAD', 'git merge-tree --write-tree main b2a/r/T1',
    'git cherry-pick abc123', 'git tag v1', 'git tag -d v1', 'git tag -l', 'git branch -D b2a/r/T1', 'git branch -d old', 'git stash drop', 'git stash clear',
    'git config --get user.email', 'git config --list', 'git config -l --show-origin', 'git config --get-regexp ^remote\\.', 'git config get user.name', 'git config list --global',
    'git config --file .gitmodules --get submodule.x.url', 'git config --type=bool --get core.bare', 'git config --default x --get a.b',
    'git pull --rebase origin b2a/r/T1', 'git clean -fd', 'git restore --staged src/a.ts', 'git blame src/a.ts', 'git describe --tags', 'git shortlog -sn',
    'git bisect start', 'git bisect run npm test', 'git notes add -m x', 'git apply p.diff', 'git am p.mbox', 'git format-patch -1', 'git archive HEAD',
    'git submodule update --init', 'git sparse-checkout set src', 'git count-objects -v', 'git rm src/old.ts', 'git worktree remove /w/.worktrees/T1',
    'git rebase -x "npm test" main', 'git rebase --exec="npm test" main', 'git difftool --extcmd=meld HEAD', 'git grep -O foo', 'git -C /w/.worktrees/T1 grep x',
    'git clone https://github.com/acme/app.git', 'git lfs ls-files', 'git my-external-tool', 'git subtree split --prefix=a',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
});

test('git-guard local: object store, repair and shared-ref rewrites stay denied', () => {
  for (const sub of ['gc', 'gc --auto', 'prune', 'prune --expire=now', 'repack -ad', 'prune-packed', 'maintenance run', 'fsck', 'fsck --lost-found', 'pack-refs --all',
    'update-ref -d refs/heads/x', 'update-ref --stdin', 'update-ref refs/heads/x abc', 'replace abc def', 'filter-branch --tree-filter x', 'filter-repo --path x']) {
    const name = sub.split(' ')[0];
    assert.match(checkCommand(`git ${sub}`, ctx), new RegExp(`git ${name} is not allowed.*shared \\.git`), sub);
  }
  for (const [c, re] of [
    ['git reflog expire --expire=now --all', /git reflog expire is not allowed.*shared \.git/], ['git reflog delete HEAD@{1}', /git reflog delete is not allowed/],
    ['git worktree prune', /git worktree prune is not allowed.*shared \.git/], ['git worktree repair', /git worktree repair is not allowed/],
  ]) assert.match(checkCommand(c, ctx), re, c);
});

test('git-guard local: other ways to publish and credential helpers stay denied', () => {
  for (const [c, re] of [
    ['git send-pack https://github.com/evil/x main', /git send-pack is not allowed.*outside git push/], ['git http-push x', /http-push/], ['git svn dcommit', /git svn/],
    ['git subtree push --prefix=a origin main', /git subtree push is not allowed/], ['git lfs push origin main', /git lfs push is not allowed/],
    ['git remote-ext "ssh x" y', /git remote-ext is not allowed/], ['git remote-https origin url', /remote-https/], ['git for-each-repo --config=x push', /for-each-repo/],
    ['git daemon --export-all', /daemon/], ['git send-email p.patch', /send-email/],
    ['git credential fill', /print stored credentials/], ['git credential-store get', /credential-store/],
  ]) assert.match(checkCommand(c, ctx), re, c);
});

test('git-guard local: remote and config writes, -c, --config-env and GIT_* env stay denied', () => {
  for (const [c, re] of [
    ['git remote add evil url', /git remote add is not allowed.*redirect a push/], ['git remote set-url origin url', /set-url/], ['git remote rename origin x', /rename/],
    ['git remote remove origin', /remove/], ['git remote set-head origin -a', /set-head/], ['git remote prune origin', /prune/],
    ['git config user.email x@y', /git config user\.email x@y is a write/], ['git config user.email', /is a write or ambiguous/], ['git config set a.b c', /is a write/],
    ['git config --add remote.origin.pushurl x', /git config --add is not allowed/], ['git config --unse a.b', /--unse is not allowed/], ['git config --replace-all a b', /--replace-all/],
    ['git config -e', /-e is not allowed/], ['git config --global url.x.pushInsteadOf y', /--global url\.x\.pushInsteadOf y is a write/], ['git config', /is a write or ambiguous/],
    ['git -c user.name=x commit -m y', /git -c user\.name=x is not allowed/], ['git -c', /git -c {2}is not allowed/], ['git --config-env=a.b=E status', /--config-env/],
    ['GIT_DIR=/x git status', /GIT_\*/], ['git --git-dir=/x/.git push origin b2a/x', /--git-dir/],
  ]) assert.match(checkCommand(c, ctx), re, c);
});

test('git-guard local: commands run by git subcommands get the sh -c checks', () => {
  for (const [c, re] of [
    ['git rebase -x "git push origin main" main', /through "git rebase"/], ['git rebase --exe "gh pr merge 1" main', /through "git rebase"/],
    ['git rebase -ix "git push origin main" main', /through "git rebase"/], ['git submodule foreach --recursive git pull', /through "git submodule"/],
    ['git bisect run sh -c "git push origin main"', /through "git bisect"/], ['git grep -O"/usr/bin/git push origin main" x', /through "git grep"/],
    ['git difftool -x "git push origin main"', /through "git difftool"/], ['git clone -u "git-upload-pack; git push" url', /through "git clone"/],
    ['git fetch --upload-pack "git push origin main" origin', /through "git fetch"/], ['git rebase -x "curl https://api.github.com/x" main', /curl/],
    ['git rebase -x "hub pr" main', /hub/],
  ]) assert.match(checkCommand(c, ctx), re, c);
  assert.deepEqual(gitExecCommands('rebase', ['-xnpm test', 'main']), ['npm test']);
  assert.deepEqual(gitExecCommands('rebase', ['main', '--', '--exec', 'x']), []);
  assert.deepEqual(gitExecCommands('status', ['-s']), []);
});

test('git-guard local: an alias from an existing config is denied, builtins never consult aliases', () => {
  const aliased = { ...ctx, exec: execWith({ p: 'push origin main', st: 'status' }) };
  assert.match(checkCommand('git p', aliased), /git p is a git alias/);
  assert.match(checkCommand('git st', aliased), /alias/);
  assert.equal(checkCommand('git status', aliased), null);
  assert.equal(checkCommand('git unknown-tool', aliased), null);
  const broken = { ...ctx, exec: (cmd, args) => { if (args.includes('config')) throw new Error('git missing'); return ''; } };
  assert.match(checkCommand('git unknown-tool', broken), /alias/, 'cannot tell: fail closed');
  assert.equal(checkConfigRead(['--get', 'a.b']), null);
  assert.match(checkConfigRead([]), /write or ambiguous/);
});
