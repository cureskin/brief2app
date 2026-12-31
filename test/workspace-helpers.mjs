// Fixtures for workspace onboarding: a workspace with several repos side by side (plus the plugin's own fork and folders that
// are not repos), and a driver that does what the onboard skill does for the repos of a round, through the CLI.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { tmpProject, write, cli } from './helpers.mjs';
import { git, mkRepo, pkg, repoMap, writeRules, writeAdr, put, identityIn, ENGINES_OFF } from './onboard-helpers.mjs';

/** A workspace: repos api, web and worker, the org knowledge repo, the plugin's fork, a folder of notes and a hidden folder. */
export function workspaceOf(t, { org } = {}) {
  const root = tmpProject(t);
  mkRepo(root, 'api', { 'package.json': pkg({ test: 'jest' }), 'src/a.ts': 'a\n' });
  mkRepo(root, 'web', { 'package.json': pkg({ build: 'vite' }) });
  mkRepo(root, 'worker', { 'package.json': pkg({ start: 'node .' }) });
  mkRepo(root, 'devops-workflows', { 'README.md': 'the org knowledge repo\n' });
  mkRepo(root, 'brief2app', { 'README.md': 'plugin fork\n' });
  git(path.join(root, 'brief2app'), 'remote', 'add', 'origin', 'git@github.com:acme-fork/brief2app.git');
  write(path.join(root, 'notes', 'todo.txt'), 'not a repo\n');
  write(path.join(root, '.hidden', 'x'), 'x\n');
  const who = identityIn(root);
  write(path.join(root, '.brief2app', 'org-config.yaml'), org ?? `schemaVersion: 1\n${ENGINES_OFF}projects:\n  shop:\n    approvers: ${JSON.stringify([who])}\n`);
  const orgFile = path.join(root, '.brief2app', 'org-config.yaml');
  const b2a = (...a) => cli(root, a);
  const as = (env) => (...a) => cli(root, a, env);
  return { root, b2a, as, orgFile, P: path.join(root, '.brief2app', 'projects', 'shop') };
}

/** system-map.json for the repos, with the given calls and queues. */
export function mapOf(repos, { calls = [], queues = [] } = {}) {
  return {
    version: 1, project: 'shop', repos: repos.map((name) => ({ name, role: name === 'web' ? 'ui' : 'api' })),
    calls, contracts: [], dataStores: [], queues, deployments: [], jobs: [], dependencyIndex: [],
    flows: [{ id: 'FLOW-001', name: 'Flow', paths: [`${repos[0]}:src/**`] }],
  };
}

/**
 * The onboard skill's steps through the CLI for the repos of this round (`work`: the init repos, or the added ones), up to
 * and including G0 approval (`smoke`: the repos to smoke-test, `gate: false` stops before the gate). `cli` is the runner to use (so a test can switch runtime between steps). Returns the gate output.
 */
export function driveRound(ws, work, { calls = [], queues = [], runner = ws.b2a, approve = true, first = false, smoke = work, gate: showGate = true } = {}) {
  const { P } = ws;
  const run = (...a) => { const r = runner(...a); assert.equal(r.code, 0, `${a.join(' ')}: ${r.stderr}`); return r; };
  const step = (s, status = 'done') => run('onboard', 'step', 'shop', s, status);
  step('read-repos', 'running');
  assert.deepEqual(Object.keys(run('onboard', 'snapshot', 'shop').json.snapshots), work, 'only this round\'s repos are snapshotted');
  assert.deepEqual(Object.keys(run('onboard', 'facts', 'shop').json.facts), work);
  for (const r of work) {
    put(path.join(P, `repo-map-${r}.json`), repoMap(r));
    writeRules(P, r);
    run('onboard', 'record-repo', 'shop', r);
  }
  step('read-repos');
  const state = run('onboard', 'status', 'shop').json;
  put(path.join(P, 'system-map.json'), mapOf(state.repos, { calls, queues }));
  assert.equal(run('onboard', 'check', 'shop').json.valid, true);
  step('system-map');
  if (first || !fs.existsSync(path.join(P, 'adr'))) writeAdr(P);
  step('decisions');
  step('compliance', 'skipped');
  run('onboard', 'agents', 'shop');
  step('agents');
  step('smoke');
  for (const r of smoke) run('onboard', 'smoke', 'shop', r, '--status', 'passed');
  if (!showGate) return null;
  const gate = run('onboard', 'gate', 'shop');
  if (approve) run('onboard', 'approve', 'shop');
  return gate.json;
}

export const jsonOf = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
export const stateOf = (root, project = 'shop') => jsonOf(path.join(root, '.brief2app', 'onboarding', project, 'state.json'));
