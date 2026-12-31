import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './helpers.mjs';
import { PR_LABEL, hasPrLabel, labelCreateCommand, labelValues } from '../lib/pr-label.mjs';

test('labelValues reads every spelling of the label flag and splits comma lists', () => {
  assert.deepEqual(labelValues(['--label', 'a,b', '-l', 'c', '--label=d', '-le', '-l=f']), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(labelValues(['--title', 'x', '--body-file', 'b.md']), []);
  assert.deepEqual(labelValues(['--label']), []);
  assert.deepEqual(labelValues(['--label', ' a , ,b ', '--', '--label', 'late']), ['a', 'b']);
  assert.deepEqual(labelValues(['--label-x', 'a', '-list', 'b']), ['ist']);
});

test('hasPrLabel needs the exact lowercase name', () => {
  assert.equal(PR_LABEL, 'brief2app');
  assert.equal(hasPrLabel(['--label', 'brief2app']), true);
  assert.equal(hasPrLabel(['--label', 'bug,brief2app']), true);
  assert.equal(hasPrLabel(['--label', 'brief2apps']), false);
  assert.equal(hasPrLabel(['--label', 'Brief2App']), false);
  assert.equal(hasPrLabel([]), false);
});

test('the create command is one the guard allows and names its repo', () => {
  assert.equal(labelCreateCommand('up/brief2app'), 'gh label create brief2app --repo up/brief2app --color 5319e7 --description "Opened through brief2app"');
});

test('every profile that tells an agent to open a pull request names the label and its one-time creation', () => {
  for (const f of ['developer', 'migration-developer']) {
    const text = fs.readFileSync(path.join(ROOT, 'agents', 'delivery', `${f}.md`), 'utf8');
    assert.match(text, /gh pr create .*--label brief2app/, f);
    assert.match(text, /gh label create brief2app --repo <owner\/repo>/, f);
    assert.match(text, /gh pr edit <n> --repo <owner\/repo> --add-label brief2app/, f);
  }
  const phases = fs.readFileSync(path.join(ROOT, 'skills', 'build', 'reference', 'phases.md'), 'utf8');
  assert.match(phases, /LABEL <owner\/repo#n> missing brief2app/);
  assert.match(phases, /--label brief2app/);
});
