import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkCommand } from '../lib/policy/rules/git/command.mjs';
import { resolveProjectRepos } from '../lib/policy/rules/git/push.mjs';
import { segments, BRACE } from '../lib/policy/shell/parse.mjs';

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
    'gh pr create --repo acme/api --base main --head b2a/r/T1 --title t --body b --label brief2app',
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
    ['gh pr edit 6 --repo acme/api --add-label x', /--add-label is allowed only for brief2app/],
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
  assert.match(checkCommand('gh pr edit 65 --repo up/brief2app --add-label x', ctx), /--add-label is allowed only for brief2app/);
  assert.match(checkCommand('gh pr edit 65 --repo other/brief2app --title x', ctx), /not allowed/);
});

test('checkCommand: review replies on the improvement target only for improve/* PRs; nothing else there', () => {
  const heads = { 65: 'improve/20261207-one-pr-per-feature', 7: 'feature/someone-else' };
  const exec = (cmd, args) => { if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'view') return heads[args[2]] ?? ''; throw new Error('unexpected'); };
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(), improveTarget: 'up/brief2app', exec };
  assert.equal(checkCommand('gh api repos/up/brief2app/pulls/65/comments/4789/replies -f body="Fixed in abc1234: done"', ctx), null);
  assert.equal(checkCommand('gh api -X POST repos/Up/Brief2App/pulls/65/comments/4789/replies -f body=ok', ctx), null);
  assert.equal(checkCommand('gh api repos/fork/brief2app/pulls/65/comments/4789/replies -f body=ok', { ...ctx, improveRepos: new Set(['fork/brief2app']) }), null);
  // a PR that is not an improve/* PR, an unknown PR and a failing lookup stay denied
  assert.match(checkCommand('gh api repos/up/brief2app/pulls/7/comments/1/replies -f body=x', ctx), /workspace repos only; on the improvement target only review replies on improve\/\* PRs/);
  assert.match(checkCommand('gh api repos/up/brief2app/pulls/99/comments/1/replies -f body=x', ctx), /workspace repos only/);
  assert.match(checkCommand('gh api repos/up/brief2app/pulls/65/comments/1/replies -f body=x', { ...ctx, exec: () => { throw new Error('gh failed'); } }), /workspace repos only/);
  // an issue comment on the target, and a reply on any other non-workspace repo, stay denied
  assert.match(checkCommand('gh api repos/up/brief2app/issues/65/comments -f body=x', ctx), /workspace repos only/);
  assert.match(checkCommand('gh api repos/evil/brief2app/pulls/65/comments/1/replies -f body=x', ctx), /workspace repos only/);
  // without a resolved improvement target nothing changes
  assert.match(checkCommand('gh api repos/up/brief2app/pulls/65/comments/1/replies -f body=x', { ...ctx, improveTarget: '' }), /workspace repos only/);
  // the reply shape rules still apply on the target
  assert.match(checkCommand('gh api repos/up/brief2app/pulls/65/comments/1/replies -F body=@x', ctx), /review reply: use exactly/);
  assert.match(checkCommand('gh api repos/up/brief2app/pulls/65/comments/1/replies -f body=x -f event=y', ctx), /got 2 fields/);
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
  assert.equal(checkCommand('gh pr create --repo up/brief2app --base main --head cureskin:improve/x --title t --body b --label brief2app', ctx), null);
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
    ['gh api -X POST repos/acme/api/pulls/7/comments/1/replies -F body=@/etc/passwd', /review reply: use exactly .*got -F\)/],
    ['gh api -X POST repos/acme/api/issues/7/comments --input body.json', /PR comment: use exactly .*got --input\)/],
    ['gh api -X POST repos/acme/api/issues/7/comments -f body=x -f event=APPROVE', /PR comment: use exactly .*got 2 fields\)/],
    ['gh api -X POST repos/acme/api/issues/7/comments -f title=x', /PR comment: use exactly .*got -f title=\.\.\.\)/],
    ['gh api -X POST repos/acme/api/issues/7/comments -H "X: y" -f body=x', /PR comment: use exactly .*got -H\)/],
    ['gh api -X PATCH repos/acme/api/issues/comments/1 -f body=x', /method PATCH is not allowed/],
    ['gh api -X DELETE repos/acme/api/pulls/7/comments/1/replies', /method DELETE is not allowed/],
    ['gh api -X POST repos/acme/api/pulls/7/reviews -f event=APPROVE', /method POST is not allowed/],
    ['gh api -X POST repos/acme/api/pulls/7/merge', /method POST is not allowed/],
    ['gh api repos/acme/api/issues/7/comments -f body=x --hostname evil.example', /PR comment: use exactly .*got --hostname\)/],
    ['gh api repos/acme/api/pulls/7/comments/$id/replies -f body=x', /needs a literal endpoint.*review reply: use exactly/],
    ['gh api repos/acme/api/issues/$N/comments -f body=x', /needs a literal endpoint.*PR comment: use exactly/],
  ]) {
    assert.match(checkCommand(bad, ctx), re, bad);
  }
});

test('checkCommand: a wrong-shaped comment POST names the allowed shape and the offending flag', () => {
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(), exec: () => '' };
  const reply = 'repos/acme/api/pulls/7/comments/4789/replies';
  const issue = 'repos/acme/api/issues/7/comments';
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const shape = (kind, got) => new RegExp(`^gh api comment POST.*${kind}: use exactly gh api repos/<owner>/<repo>/${kind === 'review reply' ? 'pulls/<n>/comments/<id>/replies' : 'issues/<n>/comments'} -f body="\\.\\.\\." \\(one -f body, optional -X POST, --jq, --silent; got ${esc(got)}\\)$`);
  for (const ok of [
    `gh api ${reply} -f body="done"`, `gh api -X POST ${reply} --raw-field body=done --silent`, `gh api ${issue} --raw-field=body=ok --jq .id`,
  ]) assert.equal(checkCommand(ok, ctx), null, ok);
  for (const [bad, kind, got] of [
    [`gh api ${reply} -F body=x`, 'review reply', '-F'],
    [`gh api ${reply} --field body=x`, 'review reply', '--field'],
    [`gh api ${reply} --field=body=x`, 'review reply', '--field'],
    [`gh api ${reply} --input body.json`, 'review reply', '--input'],
    [`gh api --input body.json ${reply}`, 'review reply', '--input'],
    [`gh api -X POST ${reply} -F body=@x`, 'review reply', '-F'],
    [`gh api ${reply} -f body=x -f event=y`, 'review reply', '2 fields'],
    [`gh api ${reply} -f body=x -f body=y`, 'review reply', '2 fields'],
    [`gh api -X POST ${reply}`, 'review reply', '0 fields'],
    [`gh api ${reply} -f text=x`, 'review reply', '-f text=...'],
    [`gh api ${issue} -F body=x`, 'PR comment', '-F'],
    [`gh api ${issue} -f body=x -H "A: b"`, 'PR comment', '-H'],
    [`gh api ${issue} -f body=x extra`, 'PR comment', 'extra argument extra'],
    ['gh api repos/acme/api/pulls/7/comments -f body=x', 'review reply', 'endpoint repos/acme/api/pulls/7/comments'],
    ['gh api repos/acme/api/issues/x/comments -F body=x', 'PR comment', 'endpoint repos/acme/api/issues/x/comments'],
  ]) assert.match(checkCommand(bad, ctx), shape(kind, got), bad);
  // the message never echoes the field values
  assert.doesNotMatch(checkCommand(`gh api ${reply} -f body=x -f text=SECRET`, ctx), /SECRET/);
  // the workspace check still comes first
  assert.match(checkCommand('gh api repos/evil/api/pulls/7/comments/1/replies -F body=x', ctx), /workspace repos only/);
  // reads and other endpoints are unchanged
  assert.equal(checkCommand(`gh api ${issue} --jq .[].id`, ctx), null);
  assert.match(checkCommand(`gh api -X GET ${issue} -F per_page=1`, ctx), /fields\/input \(implicit POST\) is not allowed/);
  for (const generic of [
    'gh api repos/acme/api/issues -f title=x', 'gh api repos/acme/api/pulls/7/reviews -F event=APPROVE', 'gh api repos/acme/api/issues/7/labels --field labels=x',
    'gh api repos/acme/api/pulls/7 --input p.json', 'gh api repos/acme/api/issues/comments/1 -f body=x',
  ]) assert.match(checkCommand(generic, ctx), /gh api with fields\/input \(implicit POST\) is not allowed/, generic);
});

test('checkCommand: any POST-like call naming a PR comments path gets the reply or PR-comment shape, never the generic denial', () => {
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(), exec: () => '' };
  const reply = 'repos/acme/api/pulls/7/comments/4789/replies';
  const issue = 'repos/acme/api/issues/7/comments';
  const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const shape = (kind, got) => new RegExp(`${kind}: use exactly gh api repos/<owner>/<repo>/${kind === 'review reply' ? 'pulls/<n>/comments/<id>/replies' : 'issues/<n>/comments'} -f body="\\.\\.\\." \\(one -f body, optional -X POST, --jq, --silent; got ${esc(got)}\\)$`);
  for (const [bad, kind, got] of [
    // a flag before the endpoint swallowed it (gh would send the header), or the endpoint came second
    [`gh api -H "Accept: application/vnd.github+json" ${reply} -f body=done`, 'review reply', '-H'],
    [`gh api --hostname evil.example ${issue} -f body=x`, 'PR comment', '--hostname'],
    [`gh api -p preview ${reply} -f body=x`, 'review reply', '-p'],
    // attached forms of the field and method flags
    [`gh api ${reply} -fbody=done`, 'review reply', '-fbody'],
    [`gh api -XPOST ${reply}`, 'review reply', '-XPOST'],
    [`gh api -XPOST ${issue} -f body=x`, 'PR comment', '-XPOST'],
    // a substituted or wrong endpoint
    ['gh api repos/acme/api/pulls/comments/4789/replies -f body=done', 'review reply', 'endpoint repos/acme/api/pulls/comments/4789/replies'],
    ['gh api repos/acme/api/pulls/7/comments?per_page=1 -f body=x', 'review reply', 'endpoint repos/acme/api/pulls/7/comments?per_page=1'],
    ['gh api /repos/acme/api/issues/N/comments --raw-field body=x', 'PR comment', 'endpoint /repos/acme/api/issues/N/comments'],
  ]) {
    const r = checkCommand(bad, ctx);
    assert.match(r, shape(kind, got), bad);
    assert.doesNotMatch(r, /implicit POST/, bad);
  }
  // the substituted endpoint names the literal-endpoint rule too, and the workspace check still applies
  assert.match(checkCommand('gh api repos/acme/api/pulls/comments/4789/replies -f body=done', ctx), /^gh api comment POST needs a literal endpoint/);
  assert.match(checkCommand('gh api -H "A: b" repos/evil/api/pulls/7/comments/1/replies -f body=x', ctx), /evil\/api is not allowed \(workspace repos only\)/);
  // the accepted shape is still allowed, with a one-line body
  assert.equal(checkCommand(`gh api ${reply} -f body="Fixed in abc1234: added the timeout"`, ctx), null);
  assert.equal(checkCommand(`gh api ${reply} -f body="Not changed: the limit is set by the caller"`, ctx), null);
  // a field value that mentions a comments path is never taken for the endpoint, nor echoed
  assert.match(checkCommand('gh api repos/acme/api/issues -f body=see/pulls/7/comments', ctx), /implicit POST/);
  // explicit GET, other methods and other endpoints keep their messages
  assert.match(checkCommand(`gh api -X GET ${issue} -F per_page=1`, ctx), /fields\/input \(implicit POST\) is not allowed/);
  assert.match(checkCommand(`gh api -X PUT ${reply} -f body=x`, ctx), /method PUT is not allowed/);
  assert.match(checkCommand('gh api repos/acme/api/issues/comments/1 -f body=x', ctx), /fields\/input \(implicit POST\) is not allowed/);
  assert.equal(checkCommand('gh api --paginate repos/acme/api/pulls/7/comments?per_page=100 --jq .[].id', ctx), null, 'the thread check GET stays allowed');
});

test('segments: a brace group needs standalone { and } words in command position; braces inside a word stay in it', () => {
  // gh placeholders and find's {} are part of their word (bash does not start a group there)
  assert.deepEqual(segments('gh api repos/{owner}/{repo}/pulls/7/comments/1/replies -f body=x'), [['gh', 'api', 'repos/{owner}/{repo}/pulls/7/comments/1/replies', '-f', 'body=x']]);
  assert.deepEqual(segments('find . -name x -exec git {} ;'), [['find', '.', '-name', 'x', '-exec', 'git', '{}']]);
  // a real group is parsed as before: its commands are their own segments
  assert.deepEqual(segments('{ git status; git push origin b2a/r/T1; } > /dev/null'), [['git', 'status'], ['git', 'push', 'origin', 'b2a/r/T1'], ['>', '/dev/null']]);
  assert.deepEqual(segments('if true; then { git push origin main; }; fi'), [['if', 'true'], ['then'], ['git', 'push', 'origin', 'main'], ['fi']]);
  assert.deepEqual(segments('{ cd /tmp && git push; }'), [['cd', '/tmp'], ['git', 'push']]);
  // an argument { or } is a word, as in bash
  assert.deepEqual(segments('echo } {'), [['echo', '}', '{']]);
  // an unquoted brace expansion is marked; quoted braces and ${...} are not
  assert.deepEqual(segments('echo b2a/{x,main} {1..3} "{a,b}" ${a,,} {x}'), [['echo', `b2a/{x,main}${BRACE}`, `{1..3}${BRACE}`, '{a,b}', '${a,,}', '{x}']]);
});

test('checkCommand: gh {owner}/{repo}/{branch} placeholders and brace expansions are refused in writes', () => {
  const ctx = { cwd: '/ws', projectRepos: new Set(['acme/api']), improveRepos: new Set(), exec: () => '' };
  for (const bad of [
    'gh api repos/{owner}/{repo}/pulls/7/comments/1/replies -f body=x',
    'gh api -X POST repos/{owner}/{repo}/issues/7/comments -f body=x',
    'gh api repos/acme/api/git/refs -f ref=refs/heads/{branch} -f sha=86476620ce9c54793eb5c8173b4e4741ddceeb10',
    "gh api 'repos/{owner}/{repo}/pulls/7/comments/1/replies' -f body=x",
    'gh api repos/acme/api/issues/7/comments -F body={repo}',
  ]) assert.match(checkCommand(bad, ctx), /placeholder is not allowed: gh fills it from the current directory's repo; write the owner\/repo literally/, bad);
  // the literal form is allowed; a read with placeholders stays a read
  assert.equal(checkCommand('gh api repos/acme/api/pulls/7/comments/1/replies -f body="Fixed in abc1234: renamed"', ctx), null);
  assert.equal(checkCommand('gh api repos/{owner}/{repo}/pulls/7/comments --jq .[].id', ctx), null);
  // brace expansion turns one checked word into several: refused where it can reach a remote or move a branch, and in
  // every gh write, even in a real group
  for (const bad of [
    'git push origin b2a/{x,main}', 'git push origin b2a/r/T{1..3}', '{ git push origin b2a/{x,main}; }',
    'git fetch origin {main,x}:refs/heads/main', 'git pull --ff-only origin {main,x}', 'git branch -D b2a/{x,main}',
    'git worktree add -b b2a/r/{T1,T2} /ws/.worktrees/T1', 'git -C /ws/{api,evil} push origin b2a/r/T1', 'git {-c,core.sshCommand=x} push origin b2a/r/T1',
    'gh pr comment 7 --repo acme/{api,evil} --body x', 'gh pr create --repo acme/api --title x --body {a,b}',
    'gh api repos/acme/api/pulls/7/comments/1/replies -f body=a{b,c}',
  ]) assert.match(checkCommand(bad, ctx), /brace expansion .*cannot be checked/, bad);
  // local, harmless uses stay allowed
  for (const ok of ['git add src/{a,b}.ts', 'git diff -- src/{a,b}.ts', 'git log --oneline -- src/{a,b}.ts', 'git branch b2a/r/{T1,T2}']) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  assert.match(checkCommand('{git,x} status', ctx), /comes from a substitution or brace expansion/);
  // a real group still gets every check
  assert.match(checkCommand('{ git push origin main; }', ctx), /not allowed/);
  assert.equal(checkCommand('{ git status; }', ctx), null);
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

test('checkCommand: git push <remote> HEAD resolves HEAD to the current named branch', () => {
  const heads = { '/ws/api': 'refs/heads/b2a/r/T1', '/ws/main': 'refs/heads/main', '/ws/improve': 'refs/heads/improve/x', '/ws/other': 'refs/heads/feature/x', '/ws/detached': '' };
  const calls = [];
  const exec = (cmd, args) => {
    if (args.includes('get-url')) return args[1] === '/ws/improve' ? 'git@github.com:me/brief2app.git' : 'git@github.com:acme/api.git';
    if (args.includes('symbolic-ref')) {
      calls.push(args);
      const ref = heads[args[1]];
      if (ref === undefined) throw new Error('not a repo');
      if (!ref) { const e = new Error('detached'); e.status = 1; throw e; }
      return ref;
    }
    return '';
  };
  const base = { projectRepos: new Set(['acme/api']), improveRepos: new Set(['me/brief2app']), exec, existsSync: (p) => p !== '/ws/new' };
  const at = (cwd) => ({ ...base, cwd });
  // same checks as an explicit branch name
  assert.equal(checkCommand('git push -u origin HEAD', at('/ws/api')), null);
  assert.equal(checkCommand('git push origin HEAD', at('/ws/api')), null);
  assert.equal(checkCommand('git push -u origin HEAD', at('/ws/improve')), null);
  assert.match(checkCommand('git push -u origin HEAD', at('/ws/main')), /protected branch "main"/);
  assert.match(checkCommand('git push -u origin HEAD', at('/ws/other')), /only b2a\/\* and improve\/\* branches/);
  // the repo check applies too: a b2a branch of a repo outside the workspace stays denied
  assert.match(checkCommand('git -C /ws/improve push origin HEAD', { ...base, cwd: '/ws/api', exec: (c, a) => (a.includes('get-url') ? 'git@github.com:evil/api.git' : exec(c, a)) }), /improve\/\* branches may only be pushed/);
  // -C is honoured, not the cwd
  calls.length = 0;
  assert.equal(checkCommand('git -C /ws/api push -u origin HEAD', at('/ws/main')), null);
  assert.deepEqual(calls.at(-1), ['-C', '/ws/api', 'symbolic-ref', '-q', 'HEAD']);
  assert.match(checkCommand('git -C /ws/main push -u origin HEAD', at('/ws/api')), /protected branch "main"/);
  // a cd target is checked as well as the cwd
  assert.match(checkCommand('cd /ws/main && git push origin HEAD', at('/ws/api')), /protected branch "main"/);
  assert.equal(checkCommand('cd /ws/api && git push origin HEAD', at('/ws/api')), null);
  // detached HEAD, an unreadable repo and an empty answer fail closed
  assert.match(checkCommand('git push -u origin HEAD', at('/ws/detached')), /ambiguous push destination HEAD.*detached/);
  assert.match(checkCommand('git push -u origin HEAD', at('/ws/missing')), /ambiguous push destination HEAD/);
  assert.match(checkCommand('git push -u origin HEAD', { ...base, cwd: '/ws/api', exec: (c, a) => (a.includes('symbolic-ref') ? '' : exec(c, a)) }), /ambiguous push destination HEAD/);
  assert.match(checkCommand('git push -u origin HEAD', { ...base, cwd: '/ws/api', exec: (c, a) => (a.includes('symbolic-ref') ? 'refs/remotes/x' : exec(c, a)) }), /ambiguous push destination HEAD/);
  // other HEAD and refs/ destinations keep their denial; HEAD:<branch> is checked by the branch
  for (const bad of ['git push origin HEAD:HEAD', 'git push origin HEAD:refs/tags/v1', 'git push origin b2a/r/T1:HEAD', 'git push origin refs/heads/x:refs/for/main']) {
    assert.match(checkCommand(bad, at('/ws/api')), /ambiguous push destination/, bad);
  }
  assert.match(checkCommand('git push origin HEAD:main', at('/ws/api')), /protected branch "main"/);
  assert.equal(checkCommand('git push origin HEAD:b2a/r/T1', at('/ws/api')), null);
  // a worktree that does not exist yet cannot be resolved: fail closed
  assert.match(checkCommand('git -C /ws/api worktree add /ws/new -b b2a/r/T2 && git -C /ws/new push origin HEAD', at('/ws/api')), /ambiguous push destination HEAD/);
  // HEAD is not read for an explicit branch
  calls.length = 0;
  checkCommand('git push origin b2a/r/T1', at('/ws/api'));
  assert.equal(calls.length, 0);
});

test('checkCommand: git push origin HEAD reads the branch of a real repo through git symbolic-ref', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-head-'));
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
  git('init', '-q', '-b', 'b2a/r/T1');
  git('remote', 'add', 'origin', 'git@github.com:acme/api.git');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x');
  const ctx = { cwd: os.tmpdir(), projectRepos: new Set(['acme/api']), improveRepos: new Set() };
  assert.equal(checkCommand(`git -C ${repo} push -u origin HEAD`, ctx), null);
  git('checkout', '-q', '-b', 'main');
  assert.match(checkCommand(`git -C ${repo} push -u origin HEAD`, ctx), /protected branch "main"/);
  git('checkout', '-q', '--detach');
  assert.match(checkCommand(`git -C ${repo} push -u origin HEAD`, ctx), /ambiguous push destination HEAD.*detached/);
});
