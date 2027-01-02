import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCommand } from '../lib/policy/rules/git/command.mjs';
import { ghApiMethod } from '../lib/policy/rules/gh/api.mjs';
import { stripPrefix } from '../lib/policy/shell/parse.mjs';

/** ctx whose exec answers `git -C <dir> remote -v` from `remotes` (dir -> url list); anything else throws. */
const ctxFor = (remotes = {}, extra = {}) => ({
  cwd: '/ws/api',
  projectRepos: new Set(['cureskin/releasebook', 'cureskin/releasebook-ui']),
  improveRepos: new Set(['up/brief2app']),
  exec: (cmd, args) => {
    if (cmd === 'git' && args[2] === 'remote' && args[3] === '-v' && remotes[args[1]]) {
      return remotes[args[1]].map((u) => `origin\t${u} (fetch)\norigin\t${u} (push)`).join('\n');
    }
    throw new Error('not a git repository');
  },
  ...extra,
});

test('gh label create/edit: allowed on a run repo, by --repo or the cwd repo', () => {
  const ctx = ctxFor({ '/ws/api': ['git@github.com:cureskin/releasebook.git'], '/ws/ui': ['https://github.com/cureskin/releasebook-ui.git'] });
  for (const ok of [
    'gh label create "area:api" --repo cureskin/releasebook --color 0e8a16 --description "API work" || true',
    'gh label create "type:bug" -R cureskin/releasebook-ui -c "#d73a4a" -d "Something is broken"',
    'gh label create p1 --repo=Cureskin/Releasebook --color=b60205 --description="Fix first"',
    'gh label create area:api --color 0e8a16',
    'cd /ws/ui && gh label create area:ui --color 1d76db',
    'gh label edit "area:api" --repo cureskin/releasebook --color 0e8a16 --description "API work"',
    'gh label edit old-name --repo cureskin/releasebook --name new-name',
    'gh label edit area:api --description "API lane"',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
});

test('gh label create/edit: refused for another repo, delete, --force and bad shapes', () => {
  const ctx = ctxFor({ '/ws/api': ['git@github.com:cureskin/releasebook.git'], '/ws/other': ['git@github.com:evil/repo.git'] });
  for (const [bad, re] of [
    ['gh label create x --repo evil/repo --color 0e8a16', /against evil\/repo is not allowed \(the repos where pull requests may be opened/],
    ['gh label edit x --repo up/brief2app --color 0e8a16', /gh label edit x on up\/brief2app is not allowed: outside the run's repos only/],
    ['gh label create x --repo ghe.example.com/cureskin/releasebook', /is not allowed/],
    ['cd /ws/other && gh label create x', /remotes include evil\/repo is not allowed/],
    ['gh label delete x --repo cureskin/releasebook --yes', /gh label delete is not allowed/],
    ['gh label clone cureskin/releasebook --repo cureskin/releasebook-ui', /gh label clone is not allowed/],
    ['gh label create x --repo cureskin/releasebook --force', /--force is not allowed.*gh label edit/],
    ['gh label create x --repo cureskin/releasebook -f', /--force is not allowed/],
    ['gh label create x --repo cureskin/releasebook --web', /option --web is not allowed/],
    ['gh label edit x --repo cureskin/releasebook --force', /option --force is not allowed/],
    ['gh label create --repo cureskin/releasebook', /exactly one label name/],
    ['gh label create a b --repo cureskin/releasebook', /exactly one label name/],
    ['gh label create x --repo cureskin/releasebook --color red', /6-digit hex/],
    ['gh label create x --repo', /--repo takes a value/],
    ['gh -R cureskin/releasebook label create x', /is not allowed/],
  ]) {
    assert.match(checkCommand(bad, ctx) || '', re, bad);
  }
});

test('gh label create/edit: refused when the target repo cannot be determined', () => {
  const ctx = ctxFor({ '/ws/api': ['git@github.com:cureskin/releasebook.git'], '/ws/mixed': ['git@github.com:cureskin/releasebook.git', '/srv/git/local.git'] });
  for (const [bad, re] of [
    ['cd /ws/notarepo && gh label create x', /cannot be determined/],
    ['cd "$DIR" && gh label create x', /cannot be determined/],
    ['cd /ws/mixed && gh label create x', /cannot be determined/],
    ['GH_REPO=evil/repo gh label create x', /when the command sets GH_REPO/],
    ['export GH_HOST=ghe.example.com; gh label create x', /when the command sets GH_HOST/],
  ]) {
    assert.match(checkCommand(bad, ctx) || '', re, bad);
  }
  assert.match(checkCommand('gh label create x', { ...ctx, env: { GH_REPO: 'evil/repo' } }), /GH_REPO is set in the environment/);
  assert.match(checkCommand('gh label create x', { ...ctx, projectRepos: new Set() }), /not allowed \(the repos where pull requests may be opened: up\/brief2app\)/);
  // An explicit run repo does not depend on the cwd or GH_REPO.
  assert.equal(checkCommand('cd /ws/notarepo && gh label create x --repo cureskin/releasebook', ctx), null);
});

test('gh writes: shell-expanded arguments and loops are refused, reads stay allowed', () => {
  const ctx = ctxFor({ '/ws/api': ['git@github.com:cureskin/releasebook.git'] });
  for (const [bad, re] of [
    // the form that ran 22 times in a real run (2026-12-28)
    ['while read n c d; do gh label create "$n" --color "$c" --description "$d" -R cureskin/releasebook-ui; done < labels.txt', /shell-expanded argument/],
    ['for n in a b; do gh label create "$n" -R cureskin/releasebook; done', /shell-expanded argument/],
    ['for n in a b; do gh label create x -R cureskin/releasebook; done', /inside a shell loop/],
    ['gh label create x -R "$REPO"', /shell-expanded argument/],
    ['gh label create "$(head -1 f)" -R cureskin/releasebook', /shell-expanded argument/],
    ['f() { gh label create "$1" -R cureskin/releasebook; }; f x', /shell-expanded argument/],
    ['gh pr create --repo cureskin/releasebook --title t --body "$(cat body.md)"', /shell-expanded argument.*--body-file/],
    ['gh pr comment 6 --repo cureskin/releasebook --body "$MSG"', /shell-expanded argument/],
    ['gh api repos/cureskin/releasebook/issues/6/comments -f body="$(cat x)"', /shell-expanded argument/],
    ['gh api repos/cureskin/releasebook/git/refs -f ref=refs/heads/test -f sha=$SHA', /sha must be a full 40-character/],
    ['if true; then gh label delete x -R cureskin/releasebook --yes; fi', /gh label delete is not allowed/],
    ['ls | xargs -n1 gh label create', /through "xargs"/],
    ['find . -name x -exec gh label delete {} \\;', /through "find"/],
    ['parallel gh label create ::: a b', /through "parallel"/],
  ]) {
    assert.match(checkCommand(bad, ctx) || '', re, bad);
  }
  for (const ok of [
    'gh pr view "$PR" --repo cureskin/releasebook --json state',
    'gh api repos/cureskin/releasebook/pulls/$N/comments',
    'for n in 1 2; do gh pr view $n --repo cureskin/releasebook; done',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
});

test('reserved words before a command no longer hide it', () => {
  const ctx = ctxFor();
  assert.deepEqual(stripPrefix(['do', 'gh', 'label', 'create']), ['gh', 'label', 'create']);
  assert.deepEqual(stripPrefix(['!', 'git', 'push']), ['git', 'push']);
  assert.match(checkCommand('for b in x; do git push --force origin main; done', ctx), /--force is not allowed/);
  assert.match(checkCommand('if ! git push origin main; then echo no; fi', ctx), /protected branch "main"/);
  assert.match(checkCommand('while true; do gh repo delete x/y --yes; done', ctx), /gh repo delete inside a shell loop cannot be checked/);
});

test('gh api: attached -X and field forms count as writes', () => {
  assert.equal(ghApiMethod(['gh', 'api', '-XDELETE', 'repos/a/b/git/refs/heads/x']), 'DELETE');
  assert.equal(ghApiMethod(['gh', 'api', '-iXPATCH', 'repos/a/b']), 'PATCH');
  assert.equal(ghApiMethod(['gh', 'api', '--method=put', 'repos/a/b']), 'PUT');
  assert.equal(ghApiMethod(['gh', 'api', 'repos/a/b']), undefined);
  const ctx = ctxFor();
  assert.match(checkCommand('gh api -XDELETE repos/cureskin/releasebook/git/refs/heads/x', ctx), /method DELETE is not allowed/);
  assert.match(checkCommand('gh api repos/cureskin/releasebook/labels -fname=x', ctx), /implicit POST/);
  assert.equal(checkCommand('gh api -X GET repos/cureskin/releasebook/labels --jq ".[].name"', ctx), null);
});

const prCtx = () => ctxFor({
  '/ws/api': ['git@github.com:cureskin/releasebook.git'],
  '/ws/brief2app': ['https://github.com/up/brief2app.git'],
  '/ws/mixed': ['git@github.com:cureskin/releasebook.git', 'https://github.com/up/brief2app.git'],
});

test('gh pr create: refused without the brief2app label, the reason gives the fix', () => {
  const ctx = prCtx();
  for (const bad of [
    'gh pr create --repo cureskin/releasebook --title t --body-file b.md',
    'gh pr create --repo up/brief2app --head me:improve/x --title t --body-file b.md --label self-improvement',
    'gh pr create --repo cureskin/releasebook --title t --label brief2apps',
    'gh pr create --repo cureskin/releasebook --title t --label Brief2App',
    'gh pr create --repo cureskin/releasebook --title t --body-file b.md -l bug',
    'gh pr create --repo cureskin/releasebook --title t --body "--label brief2app"',
  ]) {
    const reason = checkCommand(bad, ctx) || '';
    assert.match(reason, /must carry the brief2app label/, bad);
    assert.match(reason, /add --label brief2app/, bad);
    assert.match(reason, /gh label create brief2app --repo (cureskin\/releasebook|up\/brief2app) --color 5319e7/, bad);
  }
  assert.match(checkCommand('gh pr create --title t --body-file b.md', ctx), /gh label create brief2app --repo <owner\/repo>/);
});

test('gh pr create: every spelling of the brief2app label is accepted', () => {
  const ctx = prCtx();
  for (const ok of [
    'gh pr create --repo cureskin/releasebook --title t --label brief2app',
    'gh pr create --repo cureskin/releasebook --title t --label=brief2app',
    'gh pr create --repo cureskin/releasebook --title t -l brief2app',
    'gh pr create --repo cureskin/releasebook --title t -lbrief2app',
    'gh pr create --repo cureskin/releasebook --title t -l=brief2app',
    'gh pr create --repo cureskin/releasebook --title t --label bug,brief2app',
    'gh pr create --repo cureskin/releasebook --title t --label bug --label brief2app',
    'gh pr create --repo up/brief2app --head me:improve/x --title t --label self-improvement,scope:generic,brief2app',
    'gh pr create --label brief2app --title t',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  assert.match(checkCommand('gh pr create --repo evil/repo --title t --label brief2app', ctx), /against evil\/repo is not allowed/);
});

test('gh label create brief2app: allowed on the improvement target and fork, nothing else there', () => {
  const ctx = prCtx();
  for (const ok of [
    'gh label create brief2app --repo up/brief2app --color 5319e7 --description "Opened through brief2app"',
    'gh label create brief2app -R up/brief2app',
    'cd /ws/brief2app && gh label create brief2app --color 5319e7',
    'gh label create brief2app --repo cureskin/releasebook',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  assert.equal(checkCommand('gh label create brief2app --repo me/brief2app', { ...ctx, improveRepos: new Set(['up/brief2app', 'me/brief2app']) }), null);
  assert.equal(checkCommand('gh label create brief2app --repo org/brief2app', { ...ctx, improveTarget: 'org/brief2app' }), null);
  for (const [bad, re] of [
    ['gh label create other --repo up/brief2app', /gh label create other on up\/brief2app is not allowed: outside the run's repos only `gh label create brief2app`/],
    ['gh label edit brief2app --repo up/brief2app --color 0e8a16', /gh label edit brief2app on up\/brief2app is not allowed/],
    ['cd /ws/brief2app && gh label create bug', /gh label create bug on up\/brief2app is not allowed/],
    ['cd /ws/mixed && gh label create bug', /gh label create bug on up\/brief2app is not allowed/],
    ['gh label create brief2app --repo me/brief2app', /against me\/brief2app is not allowed/],
    ['gh label create brief2app --repo up/brief2app --force', /--force is not allowed/],
  ]) {
    assert.match(checkCommand(bad, ctx) || '', re, bad);
  }
});

test('gh label list: read-only, explicit --repo on a repo where pull requests may be opened', () => {
  const ctx = prCtx();
  for (const ok of [
    'gh label list --repo cureskin/releasebook',
    'gh label list -R up/brief2app --json name --jq ".[].name"',
    'gh label list --repo=cureskin/releasebook --search brief2app --limit 200',
    'gh label list --repo cureskin/releasebook --json name -q ".[].name"',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  for (const [bad, re] of [
    ['gh label list', /needs an explicit --repo/],
    ['gh label list --repo evil/repo', /against evil\/repo is not allowed/],
    ['gh label list --repo cureskin/releasebook --web', /option --web is not allowed/],
    ['gh label list --repo cureskin/releasebook extra', /takes no argument/],
    ['gh label list --repo', /--repo takes a value/],
    ['gh -R cureskin/releasebook label list', /is not allowed/],
  ]) {
    assert.match(checkCommand(bad, ctx) || '', re, bad);
  }
});

test('gh pr edit --add-label: only brief2app, on a PR the run may edit', () => {
  const ctx = prCtx();
  assert.equal(checkCommand('gh pr edit 7 --repo cureskin/releasebook --add-label brief2app', ctx), null);
  assert.equal(checkCommand('gh pr edit 7 --repo cureskin/releasebook --add-label=brief2app', ctx), null);
  assert.match(checkCommand('gh pr edit 7 --repo cureskin/releasebook --add-label bug', ctx), /allowed only for brief2app, not bug/);
  assert.match(checkCommand('gh pr edit 7 --repo cureskin/releasebook --add-label brief2app,bug', ctx), /allowed only for brief2app/);
  assert.match(checkCommand('gh pr edit 7 --repo cureskin/releasebook --add-label', ctx), /allowed only for brief2app, not nothing/);
  assert.match(checkCommand('gh pr edit 7 --repo cureskin/releasebook --remove-label brief2app', ctx), /--remove-label is not allowed/);
  assert.match(checkCommand('gh pr edit 7 --repo cureskin/releasebook', ctx), /--add-label brief2app/);
  assert.match(checkCommand('gh pr comment 7 --repo cureskin/releasebook --add-label brief2app', ctx), /--add-label is not allowed/);
});

test('gh pr create: the guard creates a missing brief2app label on an allowed repo, and only there', () => {
  const calls = [];
  const ctx = ctxFor({}, {
    exec: (cmd, args) => {
      calls.push(args.slice(0, 2).join(' ') + ' ' + args[args.indexOf('--repo') + 1]);
      if (args[0] === 'label' && args[1] === 'list') return '';
      if (args[0] === 'label' && args[1] === 'create') return '';
      throw new Error('not a git repository');
    },
  });
  assert.equal(checkCommand('gh pr create --repo cureskin/releasebook --title t --label brief2app', ctx), null);
  assert.deepEqual(calls.filter((c) => c.startsWith('label')), ['label list cureskin/releasebook', 'label create cureskin/releasebook']);
  calls.length = 0;
  assert.match(checkCommand('gh pr create --repo evil/repo --title t --label brief2app', ctx), /not allowed/);
  assert.match(checkCommand('gh pr create --repo cureskin/releasebook --title t', ctx), /add --label brief2app/);
  assert.deepEqual(calls.filter((c) => c.startsWith('label')), []);
});
