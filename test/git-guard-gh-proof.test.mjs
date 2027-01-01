import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkCommand, checkExtension, checkPrArtifact, proofLabelOf } from '../hooks/scripts/git-guard.mjs';

const ctx = {
  cwd: '/ws/api',
  projectRepos: new Set(['cureskin/releasebook', 'cureskin/releasebook-ui']),
  improveRepos: new Set(['up/brief2app']),
  exec: () => { throw new Error('not a git repository'); },
};
const URL = 'https://github.com/cureskin/releasebook/pull/12';

test('gh extension: only the plain install of github/gh-pr-artifact', () => {
  assert.equal(checkCommand('gh extension install github/gh-pr-artifact', ctx), null);
  assert.equal(checkCommand('gh extension install github/gh-pr-artifact && gh pr-artifact list 12 -R cureskin/releasebook', ctx), null);
  for (const bad of [
    'gh extension install github/gh-pr-artifact --force',
    'gh extension install --pin v1 github/gh-pr-artifact',
    'gh extension install evil/gh-thing',
    'gh extension install https://github.com/github/gh-pr-artifact',
    'gh extension install github/gh-pr-artifact-fork',
    'gh extension install .',
    'gh extension list',
    'gh extension upgrade --all',
    'gh extension remove gh-pr-artifact',
    'gh extension exec pr-artifact',
    'gh extension',
    'gh -R cureskin/releasebook extension install github/gh-pr-artifact',
    'gh extension install $EXT',
    'gh extension install `echo github/gh-pr-artifact`',
    'for e in github/gh-pr-artifact; do gh extension install github/gh-pr-artifact; done',
  ]) {
    assert.match(checkCommand(bad, ctx) || '', /is not allowed|cannot be checked/, bad);
  }
  assert.match(checkExtension(['gh', 'extension', 'list']), /the one extension a run installs is: gh extension install github\/gh-pr-artifact/);
});

test('gh pr-artifact publish: a run repo by URL or by --repo, with the allowed flags', () => {
  for (const ok of [
    `gh pr-artifact publish ${URL} --name verification-report --body-file /ws/.brief2app/runs/r/artifacts/proof/report.md --commit ${'a'.repeat(40)} --attach /p/before.png --attach /p/after.png`,
    'gh pr-artifact publish 12 --repo cureskin/releasebook --name verification-report --body-file r.md',
    'gh pr-artifact publish 12 -R cureskin/releasebook-ui --name=verification-report --body-file=r.md',
    `gh pr-artifact publish ${URL} report.html`,
    `gh pr-artifact publish ${URL} --repo cureskin/releasebook --name n --body "All passed" --type generic`,
    'gh pr-artifact publish 3 --repo up/brief2app --name verification-report --body-file r.md',
    'gh pr-artifact publish 12 --repo Cureskin/Releasebook --name n --body-file r.md',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
});

test('gh pr-artifact publish: refused for another repo, stdin, other flags and bad shapes', () => {
  for (const [bad, re] of [
    ['gh pr-artifact publish 12 --repo evil/repo --name n --body-file r.md', /against evil\/repo is not allowed/],
    ['gh pr-artifact publish https://github.com/evil/repo/pull/1 --name n --body-file r.md', /against evil\/repo is not allowed/],
    [`gh pr-artifact publish ${URL} --repo cureskin/releasebook-ui --name n --body-file r.md`, /is not allowed/],
    ['gh pr-artifact publish 12 --name n --body-file r.md', /needs an explicit --repo/],
    ['gh pr-artifact publish --repo cureskin/releasebook --name n', /needs the pull request/],
    ['gh pr-artifact publish 12 --repo cureskin/releasebook --name n --body-file -', /\(stdin\) is not allowed/],
    ['gh pr-artifact publish 12 --repo cureskin/releasebook --name n --body-file r.md --web', /option --web is not allowed/],
    ['gh pr-artifact publish 12 --repo cureskin/releasebook --name', /--name takes a value/],
    ['gh pr-artifact publish https://gitlab.com/o/r/pull/1 --name n', /must be a number or a https:\/\/github.com/],
    ['gh pr-artifact publish https://github.com/cureskin/releasebook/issues/1 --name n', /must be a number or a https:\/\/github.com/],
    ['gh pr-artifact publish feature-branch --repo cureskin/releasebook --name n', /must be a number or its URL/],
    ['gh pr-artifact --repo cureskin/releasebook publish 12 --name n', /only publish, list and view/],
    ['gh pr-artifact --yes publish 12 --repo cureskin/releasebook --name n', /put options after the subcommand/],
    ['gh pr-artifact publish 12 --repo cureskin/releasebook --name "$NAME" --body-file r.md', /shell-expanded argument/],
    ['for n in a b; do gh pr-artifact publish 12 --repo cureskin/releasebook --name x --body-file r.md; done', /inside a shell loop/],
    ['gh pr-artifact publish 12 --repo cureskin/releasebook --name `whoami` --body-file r.md', /shell-expanded argument/],
  ]) {
    assert.match(checkCommand(bad, ctx) || '', re, bad);
  }
});

test('gh pr-artifact list and view read; edit, delete and the rest are refused', () => {
  for (const ok of [
    'gh pr-artifact list 12 --repo cureskin/releasebook --commit all --json number,name,commitOid,updatedAt',
    `gh pr-artifact list ${URL} --json number,name --jq '.[].name'`,
    'gh pr-artifact view 12 7 -R cureskin/releasebook --json body --jq .body',
    'gh pr-artifact view https://github.com/cureskin/releasebook/pull/12/artifacts/7 --version 2',
    'gh pr-artifact list 12 -R cureskin/releasebook --limit 10 --type generic',
  ]) {
    assert.equal(checkCommand(ok, ctx), null, ok);
  }
  for (const [bad, re] of [
    ['gh pr-artifact delete 12 7 -R cureskin/releasebook --yes', /delete is not allowed.*only publish, list and view/],
    ['gh pr-artifact edit 12 7 -R cureskin/releasebook --body-file r.md', /edit is not allowed/],
    ['gh pr-artifact skill', /not allowed/],
    ['gh pr-artifact', /not allowed/],
    ['gh pr-artifact list 12 -R evil/repo', /against evil\/repo is not allowed/],
    ['gh pr-artifact list 12', /needs an explicit --repo/],
    ['gh pr-artifact list 12 13 -R cureskin/releasebook', /exactly one pull request/],
    ['gh pr-artifact view 12 7 -R cureskin/releasebook --web', /option --web is not allowed/],
    ['gh pr-artifact list 12 -R cureskin/releasebook --out x', /option --out is not allowed/],
  ]) {
    assert.match(checkCommand(bad, ctx) || '', re, bad);
  }
  assert.match(checkPrArtifact(['gh', 'pr-artifact'], undefined, new Set()), /only publish, list and view/);
});

test('the other gh commands stay as they were', () => {
  assert.match(checkCommand('gh --version', ctx) || '', /is not allowed/);
  assert.match(checkCommand('gh alias set x y', ctx) || '', /is not allowed/);
  assert.match(checkCommand('gh skill install github/gh-pr-artifact', ctx) || '', /is not allowed/);
});

test('gh pr edit --remove-label: only the proof sign-off label; --add-label of it is the human\'s alone', () => {
  assert.equal(checkCommand('gh pr edit 12 --repo cureskin/releasebook --remove-label proof-approved', ctx), null);
  assert.equal(checkCommand('gh pr edit 12 --repo cureskin/releasebook --remove-label=proof-approved', ctx), null);
  assert.match(checkCommand('gh pr edit 12 --repo cureskin/releasebook --remove-label brief2app', ctx), /--remove-label is allowed only for proof-approved, not brief2app/);
  assert.match(checkCommand('gh pr edit 12 --repo cureskin/releasebook --remove-label', ctx), /allowed only for proof-approved, not nothing/);
  assert.match(checkCommand('gh pr edit 12 --repo cureskin/releasebook --add-label proof-approved', ctx), /--add-label proof-approved is for the human only/);
  assert.match(checkCommand('gh pr edit 12 --repo evil/repo --remove-label proof-approved', ctx), /not allowed/);
  assert.match(checkCommand('gh pr comment 12 --repo cureskin/releasebook --remove-label proof-approved', ctx), /--remove-label is not allowed/);
  // the run's configured label (proof.humanApproval.label) replaces the default
  const custom = { ...ctx, proofLabel: 'qa-ok' };
  assert.equal(checkCommand('gh pr edit 12 --repo cureskin/releasebook --remove-label qa-ok', custom), null);
  assert.match(checkCommand('gh pr edit 12 --repo cureskin/releasebook --remove-label proof-approved', custom), /allowed only for qa-ok/);
  assert.match(checkCommand('gh pr edit 12 --repo cureskin/releasebook --add-label qa-ok', custom), /for the human only/);
});

test('proofLabelOf reads proof.humanApproval.label from the run\'s effective config, else proof-approved', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-prooflabel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(proofLabelOf(dir), 'proof-approved');
  fs.writeFileSync(path.join(dir, 'effective-config.json'), JSON.stringify({ config: { proof: { humanApproval: { required: true, label: 'qa-ok' } } } }));
  assert.equal(proofLabelOf(dir), 'qa-ok');
});
