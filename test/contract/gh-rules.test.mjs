// docs/SECURITY.md lists the gh allowlist rows; the table and GH_RULES must stay equal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { GH_RULES } from '../../lib/policy/rules/gh/segment.mjs';
import { BASE_METHODS } from '../../lib/hosts/contract.mjs';
import { ROOT } from '../helpers.mjs';

const doc = (name) => fs.readFileSync(path.join(ROOT, 'docs', name), 'utf8');

test('docs/SECURITY.md lists every GH_RULES id and no other', () => {
  const listed = [...doc('SECURITY.md').matchAll(/^\| `(gh\.[a-z.-]+)` \|/gm)].map((m) => m[1]);
  assert.deepEqual(listed, GH_RULES.map((r) => r.id));
  assert.equal(new Set(GH_RULES.map((r) => r.id)).size, GH_RULES.length, 'rule ids are unique');
});

test('docs/ADAPTERS.md names every base method of the host contract', () => {
  const text = doc('ADAPTERS.md');
  for (const m of BASE_METHODS) assert.ok(text.includes(`\`${m}`), `${m} is in docs/ADAPTERS.md`);
});
