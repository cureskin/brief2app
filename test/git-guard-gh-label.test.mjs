import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCommand, ghApiMethod } from '../hooks/scripts/git-guard.mjs';
import { stripPrefix } from '../hooks/scripts/shell-parse.mjs';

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
    ['gh label create x --repo evil/repo --color 0e8a16', /against evil\/repo is not allowed \(the run's repos only/],
    ['gh label edit x --repo up/brief2app --color 0e8a16', /against up\/brief2app is not allowed/],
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
  assert.match(checkCommand('gh label create x', { ...ctx, projectRepos: new Set() }), /not allowed \(the run's repos only: none resolved\)/);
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
