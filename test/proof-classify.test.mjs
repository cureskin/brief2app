// The proof type of a changed-file list, pinned with the cases of releasebook-ui#343 and #152 (fixtures/proof-classify.json).
// `before` is what v0.42.0 answered from path rules alone (a UI-only task was told it needs api and script proof too);
// `expected` is what the repo role and the profile's evalPaths decide: a ui repo needs ui proof, a prompt change needs eval proof.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX } from './helpers.mjs';
import { classifyFiles } from '../lib/core/proof/proof-report.mjs';
import { normalizeRole } from '../lib/core/project/repo-roles.mjs';

const { cases } = JSON.parse(fs.readFileSync(path.join(FIX, 'proof-classify.json'), 'utf8'));

for (const c of cases) {
  test(`classifyFiles: ${c.name}`, () => {
    const info = c.role == null ? null : { role: normalizeRole(c.role), evalPaths: c.evalPaths ?? [] };
    assert.deepEqual(classifyFiles(c.files, info), c.expected);
  });
}

test('only the ui-role cases changed since v0.42.0, and the eval cases are new', () => {
  const differs = (c) => JSON.stringify(c.before) !== JSON.stringify(c.expected);
  assert.equal(cases.filter((c) => c.role === 'ui' && differs(c)).length, 3);
  assert.equal(cases.filter((c) => c.role !== 'ui' && c.role !== 'api' && differs(c)).length, 0, 'other roles keep their answers');
  assert.ok(cases.some((c) => c.expected.includes('eval')));
});
