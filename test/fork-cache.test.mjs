// The guard remembers a GitHub fork's parent for an hour and knows the improve.json fork without asking (ADR-040).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createForkCache, FORK_CACHE_TTL_MS } from '../lib/policy/fork-cache.mjs';
import { checkCommand } from '../lib/policy/rules/git/command.mjs';

const dir = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-forkcache-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test('a remembered parent is read by the next process for an hour, a failed lookup is never remembered', (t) => {
  const cacheDir = dir(t);
  let clock = 1000;
  const first = createForkCache({ cacheDir, now: () => clock });
  assert.equal(first.get('me/app'), undefined);
  first.set('me/app', 'org/app');
  first.set('me/plain', '');
  const next = createForkCache({ cacheDir, now: () => clock + 1 });
  assert.deepEqual([next.get('me/app'), next.get('me/plain'), next.get('me/other')], ['org/app', '', undefined]);
  const late = createForkCache({ cacheDir, now: () => clock + FORK_CACHE_TTL_MS + 1 });
  assert.equal(late.get('me/app'), undefined, 'expired');
  fs.writeFileSync(path.join(cacheDir, 'cache', 'fork-parents.json'), '[1,2]');
  assert.equal(createForkCache({ cacheDir }).get('me/app'), undefined, 'a damaged file is an empty cache');
  assert.doesNotThrow(() => createForkCache({ cacheDir: path.join(cacheDir, 'cache', 'fork-parents.json') }).set('a/b', 'c/d'), 'an unwritable folder only loses the cache');
});

test('seeded pairs and the cache replace the gh lookup in a push check', (t) => {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'gh') return 'flash/brief2app';
    if (args.includes('get-url')) return 'https://github.com/random/brief2app.git';
    return '';
  };
  const cacheDir = dir(t);
  const base = { cwd: '/x', projectRoot: '/x', improveRepos: new Set(), improveTarget: 'flash/brief2app', exec, existsSync: () => true, projectRepos: new Set(['acme/app']) };
  const push = 'git -C /x push origin improve/x';
  assert.equal(checkCommand(push, { ...base, forkParents: createForkCache({ cacheDir }) }), null);
  assert.equal(calls.filter((c) => c.startsWith('gh api')).length, 1);
  assert.equal(checkCommand(push, { ...base, forkParents: createForkCache({ cacheDir }) }), null);
  assert.equal(calls.filter((c) => c.startsWith('gh api')).length, 1, 'the second process read the cache');
  assert.equal(createForkCache({ seed: { 'me/fork': 'flash/brief2app' } }).get('me/fork'), 'flash/brief2app');
});
