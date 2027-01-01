// The proof type of a changed-file list, pinned with the cases of releasebook-ui#343 and #152 (fixtures/proof-classify.json).
// Path rules alone decide today: a UI-only task (queries, mocks, integration e2e) is told it needs api and script proof too.
// The restructure commit that makes the repo role decide flips the ui-role cases on purpose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX } from './helpers.mjs';
import { classifyFiles } from '../lib/core/proof/proof-report.mjs';

const { cases } = JSON.parse(fs.readFileSync(path.join(FIX, 'proof-classify.json'), 'utf8'));

for (const c of cases) {
  test(`classifyFiles: ${c.name}`, () => {
    assert.deepEqual(classifyFiles(c.files), c.today);
  });
}
