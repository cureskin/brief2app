import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkCommand, resolveProjectRepos } from '../hooks/scripts/git-guard.mjs';

/** Workspace dir with child repos; returns {root, exec} where exec answers `git -C <dir> remote get-url origin`. */
function workspace({ rootIsRepo = false, children = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-ws-'));
  const origins = {};
  if (rootIsRepo) {
    fs.mkdirSync(path.join(root, '.git'));
    origins[root] = 'git@github.com:acme/root.git';
  }
  for (const [name, url] of Object.entries(children)) {
    const dir = path.join(root, name);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    if (url) origins[dir] = url;
  }
  fs.mkdirSync(path.join(root, 'not-a-repo'));
  fs.mkdirSync(path.join(root, '.hidden', '.git'), { recursive: true });
  origins[path.join(root, '.hidden')] = 'git@github.com:acme/hidden.git';
  const exec = (cmd, args) => {
    const dir = args[1];
    if (args.includes('get-url') && origins[dir]) return origins[dir];
    throw new Error('no remote');
  };
  return { root, exec };
}

test('resolveProjectRepos: a root that is a repo keeps the single-repo behaviour', () => {
  const { root, exec } = workspace({ rootIsRepo: true, children: { api: 'git@github.com:acme/api.git' } });
  assert.deepEqual([...resolveProjectRepos(root, exec)], ['acme/root']);
});

test('resolveProjectRepos: a multi-repo workspace collects GitHub origins of direct child repos', () => {
  const { root, exec } = workspace({
    children: {
      api: 'git@github.com:Acme/API.git',
      ui: 'https://github.com/acme/ui.git',
      noremote: null,
      local: '/srv/git/local.git',
    },
  });
  assert.deepEqual([...resolveProjectRepos(root, exec)].sort(), ['acme/api', 'acme/ui']);
});

test('resolveProjectRepos: missing root yields no repos', () => {
  assert.equal(resolveProjectRepos('/nonexistent/b2a-root', () => '').size, 0);
});

test('checkCommand: b2a/* pushes allowed to any workspace repo, nothing else', () => {
  const urls = { origin: 'git@github.com:acme/api.git', evil: 'git@github.com:evil/api.git' };
  const exec = (cmd, args) => {
    const u = urls[args.at(-1)];
    if (!u) throw new Error('no such remote');
    return u;
  };
  const ctx = { cwd: '/ws/api', projectRepos: new Set(['acme/api', 'acme/ui']), improveRepos: new Set(), exec };
  assert.equal(checkCommand('git push -u origin b2a/r/T1', ctx), null);
  assert.equal(checkCommand('git -C /ws/api push -u origin b2a/r/T1', ctx), null);
  assert.equal(checkCommand('git push https://github.com/acme/ui.git b2a/r/T2', ctx), null);
  assert.match(checkCommand('git push evil b2a/r/T1', ctx), /generated project's remote \(acme\/api, acme\/ui\)/);
  assert.match(checkCommand('git push origin main', ctx), /protected branch/);
  assert.match(checkCommand('git push origin feature/x', ctx), /only b2a\/\* and improve\/\*/);
  assert.match(checkCommand('git push -f origin b2a/r/T1', ctx), /not allowed/);
  assert.match(checkCommand('git push origin b2a/x', { ...ctx, projectRepos: new Set() }), /\(unknown\)/);
});

test('checkCommand: projectRepos wins over the legacy projectRepo', () => {
  const exec = () => 'git@github.com:acme/ui.git';
  const ctx = { cwd: '/ws', projectRepo: 'acme/root', projectRepos: new Set(['acme/ui']), improveRepos: new Set(), exec };
  assert.equal(checkCommand('git push origin b2a/x', ctx), null);
});

test('checkCommand: gh pr create/view/list against workspace repos only; gh repo view is read-only', () => {
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(['up/brief2app']), exec: () => '' };
  for (const ok of [
    'gh pr create --repo acme/api --base main --head b2a/r/T1 --title t --body b',
    'gh pr list --repo acme/api --head b2a/r/T1 --state open',
    'gh pr view b2a/r/T1 --repo up/brief2app',
    'gh repo view acme/api --json name',
    'gh pr checks 7 --repo acme/api',
    'gh run view --repo acme/api --job 123 --log-failed',
    'gh run list --repo acme/api --branch b2a/r/T1',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  assert.match(checkCommand('gh pr create --repo evil/api --title t --body b', ctx), /not allowed/);
  assert.match(checkCommand('gh pr merge 1 --repo evil/api', ctx), /not allowed/);
  assert.match(checkCommand('gh repo delete acme/api', ctx), /not allowed/);
  assert.match(checkCommand('gh pr checks 7 --repo evil/api', ctx), /not allowed/);
  assert.match(checkCommand('gh run view --job 123', ctx), /explicit --repo/);
  assert.match(checkCommand('gh run view --repo evil/api --job 1', ctx), /not allowed/);
  for (const ok of [
    'gh run rerun 47289926077 --repo acme/api',
    'gh run rerun 47289926077 --failed --repo acme/api',
    'gh run rerun --job 144858973989 -R acme/api',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  for (const [bad, re] of [
    ['gh run rerun 1', /explicit --repo/],
    ['gh run rerun 1 --repo evil/api', /against evil\/api is not allowed/],
    ['gh run rerun 1 --debug --repo acme/api', /option --debug is not allowed/],
    ['gh run rerun --repo acme/api', /exactly one run id/],
    ['gh run rerun 1 2 --repo acme/api', /exactly one run id/],
    ['gh run rerun abc --repo acme/api', /numeric run id/],
    ['gh run cancel 1 --repo acme/api', /not allowed/],
  ]) {
    assert.match(checkCommand(bad, ctx), re, bad);
  }
});

test('checkCommand: git mv and git ls-tree are allowed (local rename, read-only listing)', () => {
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(), exec: () => '' };
  for (const ok of ['git mv test/a.unit.test.ts src/a.unit.test.ts', 'git -C /ws/api mv a b', 'git ls-tree origin/main --name-only']) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
});

test('checkCommand: git remote is read-only', () => {
  const ctx = { cwd: '/ws', projectRepos: new Set(), improveRepos: new Set(), exec: () => '' };
  for (const ok of ['git remote', 'git remote -v', 'git remote get-url origin', 'git -C api remote show origin', 'git remote --verbose']) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  for (const bad of ['git remote add evil git@github.com:evil/x.git', 'git remote -v add evil url', 'git remote set-url origin url', 'git remote remove origin', 'git remote rename origin x']) {
    assert.match(checkCommand(bad, ctx), /git remote \S+ is not allowed/, bad);
  }
});

test('checkCommand: git pull is local integration, any flags; only git -c stays denied', () => {
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(), exec: () => 'https://github.com/acme/api.git' };
  for (const ok of ['git pull', 'git pull --ff-only', 'git pull --rebase origin b2a/r/T1', 'git -C /ws/.worktrees/T1 pull --ff-only origin b2a/r/T1', 'git pull --no-ff origin main',
    'git pull -s ours origin x', 'git pull --allow-unrelated-histories origin x', 'git pull origin b2a/r/T1:b2a/r/T1', 'git pull ../other main']) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  assert.match(checkCommand('git -c pull.rebase=true pull --ff-only origin main', ctx), /git -c pull\.rebase=true is not allowed/);
  assert.match(checkCommand('git pull --upload-pack="git push origin main" origin x', ctx), /through "git pull"/);
});

test('checkCommand: gh pr close only on workspace repos, explicit --repo, no branch deletion', () => {
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(['up/brief2app']), exec: () => '' };
  for (const ok of [
    'gh pr close 6 --repo acme/api',
    'gh pr close 6 -R acme/api --comment "Not required"',
    'gh pr close https://github.com/acme/api/pull/6 --repo=acme/api -c done',
    'gh pr close b2a/r/T1 --repo Acme/API',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  for (const [bad, re] of [
    ['gh pr close 6', /explicit --repo/],
    ['gh pr close 6 --repo evil/api', /not allowed/],
    ['gh pr close 6 --repo up/brief2app', /not allowed/],
    ['gh pr close 6 --repo acme/api --delete-branch', /--delete-branch is not allowed/],
    ['gh pr close 6 --repo acme/api -d', /-d is not allowed/],
    ['gh pr close 6 7 --repo acme/api', /exactly one PR/],
    ['gh pr close --repo acme/api', /exactly one PR/],
    ['gh -R acme/api pr close 6', /not allowed/],
  ]) {
    assert.match(checkCommand(bad, ctx), re, bad);
  }
  assert.match(checkCommand('gh pr merge 6 --repo acme/api --squash --body x', ctx), /--body is not allowed/);
  assert.match(checkCommand('gh pr reopen 6 --repo acme/api', ctx), /not allowed/);
});

test('checkCommand: gh pr comment / edit only on workspace repos, explicit --repo, text flags only', () => {
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(['up/brief2app']), exec: () => '' };
  for (const ok of [
    'gh pr comment 6 --repo acme/api --body "Added a second commit"',
    'gh pr comment 6 -R acme/api -F notes.md',
    'gh pr comment https://github.com/acme/api/pull/6 --repo=acme/api --body-file=-',
    'gh pr edit 6 --repo acme/api --body-file body.md',
    'gh pr edit 6 --repo acme/api --title "ci: fix" -b "text"',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  for (const [bad, re] of [
    ['gh pr comment 6 --body x', /explicit --repo/],
    ['gh pr comment 6 --repo evil/api --body x', /not allowed/],
    ['gh pr edit 6 --repo acme/api --base main', /--base is not allowed/],
    ['gh pr edit 6 --repo acme/api --add-label x', /--add-label is not allowed/],
    ['gh pr edit 6 --repo acme/api --add-reviewer bob', /--add-reviewer is not allowed/],
    ['gh pr comment 6 --repo acme/api --title x', /--title is not allowed/],
    ['gh pr comment 6 --repo acme/api --edit-last --body x', /--edit-last is not allowed/],
    ['gh pr comment 6 --repo acme/api --web', /--web is not allowed/],
    ['gh pr comment 6 7 --repo acme/api --body x', /exactly one PR/],
    ['gh pr comment 6 --repo acme/api', /needs --body/],
    ['gh -R acme/api pr comment 6 --body x', /not allowed/],
  ]) {
    assert.match(checkCommand(bad, ctx), re, bad);
  }
});

test('checkCommand: gh pr comment / edit on the improvement target only for improve/* PRs', () => {
  const heads = { 65: 'improve/20261207-one-pr-per-feature', 7: 'feature/someone-else' };
  const exec = (cmd, args) => { if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'view') return heads[args[2]] ?? ''; throw new Error('unexpected'); };
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(), improveTarget: 'up/brief2app', exec };
  assert.equal(checkCommand('gh pr edit 65 --repo up/brief2app --body-file body.md', ctx), null);
  assert.equal(checkCommand('gh pr comment 65 --repo up/brief2app --body "Updated"', ctx), null);
  assert.match(checkCommand('gh pr edit 7 --repo up/brief2app --title x', ctx), /only for improve\/\* PRs/);
  assert.match(checkCommand('gh pr edit 99 --repo up/brief2app --title x', ctx), /only for improve\/\* PRs/);
  assert.match(checkCommand('gh pr edit 65 --repo up/brief2app --add-label x', ctx), /--add-label is not allowed/);
  assert.match(checkCommand('gh pr edit 65 --repo other/brief2app --title x', ctx), /not allowed/);
});

test('checkCommand: improve/* pushes go to the selfImprove target or a GitHub fork of it, before improve.json exists', () => {
  const urls = { origin: 'git@github.com:cureskin/brief2app.git', up: 'https://github.com/up/brief2app.git', other: 'git@github.com:evil/brief2app.git' };
  const parents = { 'cureskin/brief2app': 'up/brief2app', 'evil/brief2app': 'someone/else' };
  const exec = (cmd, args) => {
    if (cmd === 'gh') return parents[args[1].replace(/^repos\//, '')] ?? '';
    const u = urls[args.at(-1)];
    if (!u) throw new Error('no such remote');
    return u;
  };
  const ctx = { cwd: '/ws/brief2app', projectRepos: new Set(['acme/api']), improveRepos: new Set(), improveTarget: 'up/brief2app', exec };
  assert.equal(checkCommand('git push -u origin improve/20261203-fix', ctx), null);
  assert.equal(checkCommand('git push up improve/20261203-fix', ctx), null);
  assert.match(checkCommand('git push other improve/20261203-fix', ctx), /improvement target or your fork/);
  assert.match(checkCommand('git push origin improve/x', { ...ctx, improveTarget: '' }), /improvement target or your fork/);
  assert.equal(checkCommand('gh pr create --repo up/brief2app --base main --head cureskin:improve/x --title t --body b', ctx), null);
  assert.match(checkCommand('gh pr close 3 --repo up/brief2app', ctx), /not allowed/);
  assert.match(checkCommand('git push -f origin improve/x', ctx), /not allowed/);
});

test('checkCommand: a push from a worktree added earlier in the same command uses the parent repo remotes', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-wt-'));
  const repo = path.join(base, 'api');
  fs.mkdirSync(repo);
  const existing = path.join(base, 'existing');
  fs.mkdirSync(existing);
  const origins = { [repo]: 'git@github.com:acme/api.git', [existing]: 'git@github.com:evil/api.git' };
  const exec = (cmd, args) => {
    if (origins[args[1]]) return origins[args[1]];
    throw new Error('not a git repo');
  };
  const ctx = { cwd: base, projectRepos: new Set(['acme/api']), improveRepos: new Set(), exec };
  const wt = path.join(base, '.worktrees', 'T1');
  assert.equal(checkCommand(`git -C ${repo} worktree add -q ${wt} -b b2a/r/T1 origin/main && git -C ${wt} push -u origin b2a/r/T1`, ctx), null);
  assert.equal(checkCommand(`git -C ${repo} worktree add -b b2a/r/T1 -- ${wt} && git -C ${wt} push origin b2a/r/T1`, ctx), null);
  // an existing directory keeps its own remotes, even after a worktree add naming it
  assert.match(checkCommand(`git -C ${repo} worktree add ${existing}; git -C ${existing} push origin b2a/r/T1`, ctx), /not evil\/api/);
  // without the worktree add, a path that does not exist gets a hint to split the command
  assert.match(checkCommand(`git -C ${wt} push origin b2a/r/T1`, ctx), /does not exist when the command is checked/);
  // the mapping does not leak to a different path
  assert.match(checkCommand(`git -C ${repo} worktree add ${wt} && git -C ${wt}-other push origin b2a/r/T1`, ctx), /does not exist/);
});

test('checkCommand: gh api POST may only reply to review comments or comment on PRs of workspace repos', () => {
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(), exec: () => '' };
  for (const ok of [
    'gh api -X POST repos/acme/api/pulls/7/comments/4789/replies -f body="Removed in feeb0c3"',
    'gh api repos/Acme/API/pulls/7/comments/4789/replies -f body=done --jq .html_url',
    'gh api --method POST /repos/acme/api/issues/7/comments --raw-field body=ok --silent',
    'gh api repos/acme/api/pulls/7/comments --jq .[].body',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  for (const [bad, re] of [
    ['gh api -X POST repos/evil/api/pulls/7/comments/1/replies -f body=x', /workspace repos only/],
    ['gh api -X POST repos/acme/api/pulls/7/comments/1/replies -F body=@/etc/passwd', /-F is not allowed/],
    ['gh api -X POST repos/acme/api/issues/7/comments --input body.json', /--input is not allowed/],
    ['gh api -X POST repos/acme/api/issues/7/comments -f body=x -f event=APPROVE', /exactly one field/],
    ['gh api -X POST repos/acme/api/issues/7/comments -f title=x', /exactly one field/],
    ['gh api -X POST repos/acme/api/issues/7/comments -H "X: y" -f body=x', /-H is not allowed/],
    ['gh api -X PATCH repos/acme/api/issues/comments/1 -f body=x', /method PATCH is not allowed/],
    ['gh api -X DELETE repos/acme/api/pulls/7/comments/1/replies', /method DELETE is not allowed/],
    ['gh api -X POST repos/acme/api/pulls/7/reviews -f event=APPROVE', /method POST is not allowed/],
    ['gh api -X POST repos/acme/api/pulls/7/merge', /method POST is not allowed/],
    ['gh api repos/acme/api/issues/7/comments -f body=x --hostname evil.example', /--hostname is not allowed/],
    ['gh api repos/acme/api/pulls/7/comments/$id/replies -f body=x', /needs a literal endpoint/],
    ['gh api repos/acme/api/issues/$N/comments -f body=x', /needs a literal endpoint/],
  ]) {
    assert.match(checkCommand(bad, ctx), re, bad);
  }
});

test('checkCommand: gh api may create (never update or delete) a branch on a workspace repo', () => {
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(), exec: () => '' };
  const sha = '86476620ce9c54793eb5c8173b4e4741ddceeb10';
  for (const ok of [
    `gh api repos/acme/api/git/refs -f ref=refs/heads/test -f sha=${sha} --jq .ref`,
    `gh api -X POST /repos/Acme/API/git/refs -f ref=refs/heads/release-candidate.dist -f sha=${sha}`,
    `gh api --method POST repos/acme/api/git/refs --raw-field sha=${sha} --raw-field ref=refs/heads/production --silent`,
    'gh api repos/acme/api/git/refs/heads/main --jq .object.sha',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  for (const [bad, re] of [
    [`gh api repos/evil/api/git/refs -f ref=refs/heads/test -f sha=${sha}`, /workspace repos only/],
    [`gh api -X PATCH repos/acme/api/git/refs/heads/main -f sha=${sha} -F force=true`, /method PATCH is not allowed/],
    ['gh api -X DELETE repos/acme/api/git/refs/heads/production', /method DELETE is not allowed/],
    [`gh api repos/acme/api/git/refs -f ref=refs/heads/test -f sha=${sha} -F force=true`, /-F is not allowed/],
    [`gh api repos/acme/api/git/refs -f ref=refs/heads/test -f sha=${sha} -f force=true`, /exactly two fields/],
    [`gh api repos/acme/api/git/refs -f ref=refs/tags/v1 -f sha=${sha}`, /not a valid refs\/heads/],
    [`gh api repos/acme/api/git/refs -f ref=refs/heads/a..b -f sha=${sha}`, /not a valid refs\/heads/],
    ['gh api repos/acme/api/git/refs -f ref=refs/heads/test -f sha=main', /40-character/],
    [`gh api repos/acme/api/git/refs -f ref=refs/heads/test -f sha=${sha} --input x.json`, /--input is not allowed/],
    [`gh api repos/acme/api/git/refs -f ref=refs/heads/test -f sha=${sha} --hostname evil.example`, /--hostname is not allowed/],
  ]) {
    assert.match(checkCommand(bad, ctx), re, bad);
  }
});

/** exec that also answers `git -C <dir> rev-parse --git-dir` for dirs holding a .git directory. */
function cdWorkspace() {
  const ws = workspace({ children: { api: 'git@github.com:acme/api.git', other: 'git@github.com:evil/other.git' } });
  const exec = (cmd, args) => {
    if (args.includes('rev-parse')) {
      if (fs.existsSync(path.join(args[1], '.git'))) return '.git';
      throw new Error('not a git repository');
    }
    return ws.exec(cmd, args);
  };
  return { root: ws.root, exec, projectRepos: new Set(['acme/api']) };
}

test('push after cd into a project worktree is checked against that worktree, not the session cwd', () => {
  const { root, exec, projectRepos } = cdWorkspace();
  const api = path.join(root, 'api');
  assert.equal(checkCommand(`cd ${api} && git push origin b2a/run/T1`, { cwd: root, exec, projectRepos, improveRepos: new Set() }), null);
  assert.equal(checkCommand(`cd api && git push origin b2a/run/T1`, { cwd: root, exec, projectRepos, improveRepos: new Set() }), null);
});

test('push after cd into a non-project repo is denied even when the session cwd is a project repo', () => {
  const { root, exec, projectRepos } = cdWorkspace();
  const r = checkCommand(`cd ${path.join(root, 'other')} && git push origin b2a/run/T1`, { cwd: path.join(root, 'api'), exec, projectRepos, improveRepos: new Set() });
  assert.match(r, /evil\/other/);
});

test('push after a cd whose target cannot be read is denied unless git -C names an absolute path', () => {
  const { root, exec, projectRepos } = cdWorkspace();
  const ctx = { cwd: path.join(root, 'api'), exec, projectRepos, improveRepos: new Set() };
  assert.match(checkCommand('cd "$DIR" && git push origin b2a/run/T1', ctx), /cd whose target cannot be checked/);
  assert.match(checkCommand('cd - && git push origin b2a/run/T1', ctx), /cd whose target cannot be checked/);
  assert.equal(checkCommand(`cd "$DIR" && git -C ${path.join(root, 'api')} push origin b2a/run/T1`, ctx), null);
});

test('a session cwd that is not a git repo is skipped when a cd target resolves', () => {
  const { root, exec, projectRepos } = cdWorkspace();
  const ctx = { cwd: path.join(root, 'not-a-repo'), exec, projectRepos, improveRepos: new Set() };
  assert.equal(checkCommand(`cd ${path.join(root, 'api')}; git push origin b2a/run/T1`, ctx), null);
  assert.match(checkCommand('git push origin b2a/run/T1', ctx), /unidentified remote "origin"/);
});

test('checkCommand: gh pr merge on one workspace PR with explicit --repo, allowlisted flags only', () => {
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(['up/brief2app']), exec: () => '' };
  for (const ok of [
    'gh pr merge 6 --repo acme/api',
    'gh pr merge 6 --repo acme/api --squash',
    'gh pr merge 6 -R acme/api --merge --match-head-commit 0123abc',
    'gh pr merge https://github.com/acme/api/pull/6 --repo=acme/api -r --match-head-commit=0123abc',
    'gh pr merge 6 --repo acme/api --squash --admin',
    'gh pr merge 6 --repo acme/api --auto --squash',
    'gh pr merge 6 --repo acme/api --disable-auto',
    'gh pr merge 6 --repo acme/api --squash --delete-branch',
    'gh pr merge 6 --repo acme/api -s -d --match-head-commit 0123abc',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  for (const [bad, re] of [
    ['gh pr merge 6', /explicit --repo/],
    ['gh pr merge 6 --repo evil/api --squash', /against evil\/api is not allowed/],
    ['gh pr merge 6 --repo up/brief2app --squash', /not allowed/],
    ['gh pr merge 6 --repo evil/api --admin', /against evil\/api is not allowed/],
    ['gh pr merge 6 --repo acme/api --squash --body x', /--body is not allowed/],
    ['gh pr merge 6 --repo acme/api --subject x', /--subject is not allowed/],
    ['gh pr merge 6 --repo acme/api --body-file b.md', /--body-file is not allowed/],
    ['gh pr merge 6 --repo acme/api --author-email a@b.c', /--author-email is not allowed/],
    ['gh pr merge 6 7 --repo acme/api', /exactly one PR/],
    ['gh pr merge --repo acme/api', /exactly one PR/],
    ['gh -R acme/api pr merge 6', /not allowed/],
  ]) {
    assert.match(checkCommand(bad, ctx), re, bad);
  }
});

test('checkCommand: gh repo sync and clone only for the improvement target or a fork of it, never --force', () => {
  const parents = { 'cureskin/brief2app': 'up/brief2app', 'evil/brief2app': 'someone/else' };
  const exec = (cmd, args) => { if (cmd === 'gh') return parents[args[1].replace(/^repos\//, '')] ?? ''; throw new Error('unexpected'); };
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(), improveTarget: 'up/brief2app', exec };
  for (const ok of [
    'gh repo sync cureskin/brief2app',
    'gh repo sync cureskin/brief2app --branch main',
    'gh repo sync cureskin/brief2app -b main',
    'gh repo clone up/brief2app /home/u/projects/brief2app-x',
    'gh repo clone https://github.com/cureskin/brief2app',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  assert.equal(checkCommand('gh repo sync me/brief2app', { ...ctx, improveTarget: '', improveRepos: new Set(['me/brief2app']) }), null, 'fork named in improve.json');
  for (const [bad, re] of [
    ['gh repo sync cureskin/brief2app --force', /--force is not allowed/],
    ['gh repo sync acme/api', /only for the improvement target/],
    ['gh repo sync evil/brief2app', /only for the improvement target/],
    ['gh repo sync', /takes the repository explicitly/],
    ['gh repo sync cureskin/brief2app --source evil/x', /--source is not allowed/],
    ['gh repo clone acme/api', /only for the improvement target/],
    ['gh repo clone other/thing dir', /only for the improvement target/],
    ['gh repo clone up/brief2app dir -- --upload-pack=x', /-- is not allowed/],
    ['gh repo clone up/brief2app dir extra', /optional directory/],
    ['gh repo clone up/brief2app -u up', /-u is not allowed/],
  ]) {
    assert.match(checkCommand(bad, ctx), re, bad);
  }
  assert.match(checkCommand('gh repo sync cureskin/brief2app', { ...ctx, improveTarget: '' }), /only for the improvement target/, 'self-improvement off');
});
