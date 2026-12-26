// Shared fixtures for the existing-project tests: git repos in a workspace, repo maps, a system map, an onboarded project.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpProject, readFix, write } from './helpers.mjs';
import * as pp from '../lib/project-profile.mjs';
import { writeJson } from '../lib/fsutil.mjs';

export const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
export const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A repo in the workspace with files committed on main. */
export function mkRepo(root, name, files) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  commit(dir, files);
  return dir;
}
export function commit(dir, files, msg = 'c') {
  for (const [f, text] of Object.entries(files)) write(path.join(dir, f), text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

export const pkg = (scripts) => JSON.stringify({ name: 'x', version: '1.0.0', scripts }, null, 2);

/** A repo map for `repo` from the fixture, without `recorded`. */
export function repoMap(repo) {
  const m = readFix('repo-map.json');
  delete m.recorded;
  return { ...m, repo, remote: `example-org/${repo}` };
}

/** System map for repos api and web. */
export function systemMap() {
  return {
    version: 1, project: 'shop',
    repos: [{ name: 'api', role: 'api' }, { name: 'web', role: 'ui' }],
    calls: [{ from: 'web', to: 'api', via: 'http', contract: 'CON-api' }],
    contracts: [{ id: 'CON-api', kind: 'openapi', owner: 'api', consumers: ['web'], generatedClients: [{ repo: 'web' }] }],
    dataStores: [{ id: 'db', kind: 'postgres', owner: 'api', readers: ['api'], writers: ['api'] }],
    queues: [{ id: 'q', producers: ['api'], consumers: ['api'] }],
    deployments: [{ repo: 'web', environment: 'test' }],
    jobs: [{ id: 'cron', repo: 'api', kind: 'cron' }],
    dependencyIndex: [{ unit: 'api:src/lib/money.ts', dependents: ['web:src/checkout/**'] }],
    flows: [{ id: 'FLOW-001', name: 'Checkout', paths: ['web:src/checkout/**', 'api:src/orders/**'] }],
  };
}

/** Workspace with repos api and web, an onboarding state, repo maps recorded and a system map. */
export function onboarded(t, { compliance = false } = {}) {
  const root = tmpProject(t);
  mkRepo(root, 'api', { 'package.json': pkg({ test: 'jest' }), '.github/workflows/ci.yml': 'on: push\n', 'CLAUDE.md': '# api\n', 'node_modules/x/package.json': pkg({ a: 'b' }), 'src/a.ts': 'a\n' });
  mkRepo(root, 'web', { 'package.json': pkg({ build: 'vite' }), 'README.md': 'web\n' });
  const dir = path.join(root, '.brief2app', 'projects', 'shop');
  const state = pp.createOnboarding(root, { project: 'shop', repos: ['api', 'web'], profileDir: dir });
  for (const r of ['api', 'web']) {
    writeJson(pp.repoMapFile(dir, r), repoMap(r));
    pp.recordRepo(dir, root, r);
  }
  writeJson(path.join(dir, 'system-map.json'), systemMap());
  if (compliance) writeJson(path.join(dir, 'compliance-profile.json'), readFix('compliance-profile.json'));
  return { root, dir, state };
}

