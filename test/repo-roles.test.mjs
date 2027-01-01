// The repo role decides what is UI code (ADR-040): the profile first, path rules only for an api, mixed or unprofiled repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { isEvalFile, isUiFileIn } from '../lib/core/project/repo-roles.mjs';

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const ROOT = path.resolve(import.meta.dirname, '..');

test('a ui repo treats every code file as UI, other roles never do, api and unprofiled repos use path rules', () => {
  assert.equal(isUiFileIn('src/queries/useOrders.ts', { role: 'ui' }), true);
  assert.equal(isUiFileIn('src/queries/useOrders.ts', { role: 'api' }), false);
  assert.equal(isUiFileIn('src/queries/useOrders.ts', null), false);
  assert.equal(isUiFileIn('src/pages/Orders.tsx', null), true);
  assert.equal(isUiFileIn('src/pages/Orders.tsx', { role: 'api' }), true);
  assert.equal(isUiFileIn('src/pages/Orders.tsx', { role: 'library' }), false);
  assert.equal(isUiFileIn('src/pages/Orders.tsx', { role: null }), true);
});

test('evalPaths match globs and folders', () => {
  const info = { evalPaths: ['src/prompt/**', 'evals'] };
  assert.equal(isEvalFile('src/prompt/a.md', info), true);
  assert.equal(isEvalFile('evals/x/y.yaml', info), true);
  assert.equal(isEvalFile('src/services/a.ts', info), false);
  assert.equal(isEvalFile('src/prompt/a.md', null), false);
});

test('parallel-review takes uiChanged from review-scope over its own path guess', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'workflows/parallel-review.js'), 'utf8').replace(/^export const meta = /, 'const meta = ');
  const run = async (extra) => {
    const agent = async (prompt, o) => ({ status: 'done', outputs: [], summary: o.label });
    const parallel = async (thunks) => Promise.all(thunks.map((f) => f()));
    const fn = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', src);
    return fn(agent, parallel, null, () => {}, () => {}, { runDir: '/r', phase: 'P1', branch: 'b2a/x/phase-P1', stage: 'review', ...extra }, null, null);
  };
  assert.equal((await run({ changedFiles: ['src/queries/a.ts'], uiChanged: true })).ux.summary, 'ux-review');
  assert.equal((await run({ changedFiles: ['src/pages/A.tsx'], uiChanged: false })).ux.summary, 'no UI files changed');
  assert.equal((await run({ changedFiles: ['src/pages/A.tsx'] })).ux.summary, 'ux-review');
});
