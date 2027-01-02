// The repo role decides what is UI code (ADR-040): the profile first, path rules only for an api, mixed or unprofiled repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeJson } from '../lib/util/fsutil.mjs';
import { validate } from '../lib/util/validate.mjs';
import { classifyFiles } from '../lib/core/proof/proof-report.mjs';
import { isEvalFile, isUiFileIn, repoInfo } from '../lib/core/project/repo-roles.mjs';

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

function runWith(t, { profile, config }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-repoinfo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir, { recursive: true });
  const profileDir = path.join(dir, 'profile');
  if (profile) {
    writeJson(path.join(runDir, 'run-state.json'), { profileDir });
    writeJson(path.join(profileDir, 'system-map.json'), { repos: profile });
  }
  if (config) writeJson(path.join(runDir, 'effective-config.json'), { config });
  return runDir;
}

const DECLARED = { proof: { repos: { releasebook: { role: 'api', evalPaths: ['src/prompt/**'] }, shop: { role: 'ui' } } } };

test('repoInfo: a repo in the profile wins over the org config', (t) => {
  const runDir = runWith(t, { profile: [{ name: 'releasebook', role: 'library', evalPaths: ['evals/**'] }], config: DECLARED });
  assert.deepEqual(repoInfo(runDir, 'releasebook'), { role: 'library', evalPaths: ['evals/**'] });
});

test('repoInfo: with no profile, or a repo not in it, proof.repos of the org config gives role and evalPaths', (t) => {
  const none = runWith(t, { config: DECLARED });
  assert.deepEqual(repoInfo(none, 'releasebook'), { role: 'api', evalPaths: ['src/prompt/**'] });
  assert.deepEqual(repoInfo(none, 'shop'), { role: 'ui', evalPaths: [] });
  const other = runWith(t, { profile: [{ name: 'billing', role: 'api' }], config: DECLARED });
  assert.deepEqual(repoInfo(other, 'releasebook'), { role: 'api', evalPaths: ['src/prompt/**'] });
  const info = repoInfo(none, 'releasebook');
  assert.deepEqual(classifyFiles(['src/prompt/classify.md'], info), ['eval']);
});

test('repoInfo: in neither the profile nor the config it is null', (t) => {
  assert.equal(repoInfo(runWith(t, { config: DECLARED }), 'other'), null);
  assert.equal(repoInfo(runWith(t, { config: { schemaVersion: 1 } }), 'releasebook'), null);
  assert.equal(repoInfo(runWith(t, {}), 'releasebook'), null);
});

test('org-config schema accepts proof.repos and refuses an unknown role or key', () => {
  const org = (repos) => ({ schemaVersion: 1, proof: { repos } });
  assert.equal(validate('org-config.schema.json', org(DECLARED.proof.repos)).valid, true);
  assert.equal(validate('org-config.schema.json', org({ a: { role: 'web app' } })).valid, false);
  assert.equal(validate('org-config.schema.json', org({ a: { evalpaths: [] } })).valid, false);
});
