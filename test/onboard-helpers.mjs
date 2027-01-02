// Shared fixtures for the existing-project tests: git repos in a workspace, repo maps, a system map, an onboarded project.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpProject, readFix, write, cli } from './helpers.mjs';
import * as pp from '../lib/core/project/project-profile.mjs';
import { writeJson } from '../lib/util/fsutil.mjs';
import { writeIndex } from '../lib/core/project/adr.mjs';

/** The repo-reader's path-scoped rules for a repo map from the fixture: a summary and one file per folder. */
export function writeRules(P, repo) {
  write(path.join(P, 'rules', repo, 'AGENTS.md'), `# ${repo}\n\nFeature folders; jest next to the file. New code goes to src/modules.\n`);
  write(path.join(P, 'rules', repo, 'legacy.md'), '---\npaths:\n  - "src/legacy/**"\n---\n# Legacy routes\n\nOne file per route; mocha tests in test/legacy.\n');
  write(path.join(P, 'rules', repo, 'modules.md'), '---\npaths:\n  - "src/modules/**"\n---\n# Modules (preferred for new files)\n\nsrc/modules/<feature>/index.ts with a DI container.\n');
}

/** One recorded decision as a MADR 4.0 file, with the folder's index.md. */
export function writeAdr(P, { id = 'ADR-0001', file = '0001-sessions-in-redis.md', paths = ['api:src/auth/**'] } = {}) {
  write(path.join(P, 'adr', file), `---\ntype: adr\nid: ${id}\nstatus: accepted\ndate: 2026-12-26\npaths: ${JSON.stringify(paths)}\nsource: recorded-from-code\n---\n# Sessions in Redis\n\n## Context and Problem Statement\n\nRecorded from existing code: api/src/auth/session.ts.\n\n## Considered Options\n\n* Redis sessions\n\n## Decision Outcome\n\nChosen option: "Redis sessions", because the code uses them.\n\n### Consequences\n\n* Good, because sessions survive restarts\n`);
  writeIndex(path.join(P, 'adr'));
}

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
    writeRules(dir, r);
    pp.recordRepo(dir, root, r, { snapshot: pp.takeSnapshot(root, 'shop', path.join(root, r), r) });
  }
  writeJson(path.join(dir, 'system-map.json'), systemMap());
  if (compliance) writeJson(path.join(dir, 'compliance-profile.json'), readFix('compliance-profile.json'));
  return { root, dir, state };
}


export const json = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
export const put = (f, obj) => write(f, `${JSON.stringify(obj, null, 2)}\n`);

/** The identity the CLI records as approver when run in `cwd` (same rule as approverIdentity). */
export function identityIn(cwd) {
  const r = spawnSync('git', ['config', 'user.email'], { cwd, encoding: 'utf8' });
  return (r.status === 0 && r.stdout.trim()) || process.env.USER || 'unknown';
}

/** Workspace with repos api and web and an org config naming project shop. */
/** Org-config line that turns both code-graph engines off (tests that do not exercise the engines). */
export const ENGINES_OFF = 'engines: { systemMap: off, impact: off }\n';

export function workspace(t, { approvers } = {}) {
  const root = tmpProject(t);
  mkRepo(root, 'api', { 'package.json': pkg({ test: 'jest' }), 'src/lib/money.ts': 'export const round = 1;\n', 'CLAUDE.md': '# api\n' });
  mkRepo(root, 'web', { 'package.json': pkg({ build: 'vite' }) });
  const who = approvers ?? [identityIn(root)];
  // The engines are required (ADR-030); these tests are about the profile, so they turn both off explicitly.
  write(path.join(root, '.brief2app', 'org-config.yaml'), `schemaVersion: 1\n${ENGINES_OFF}projects:\n  shop:\n    repos: [api, web]\n    approvers: ${JSON.stringify(who)}\n`);
  return { root, b2a: (...a) => cli(root, a), P: path.join(root, '.brief2app', 'projects', 'shop') };
}

/** Steps 1-7 through the CLI, ending ready for G0. */
export function onboardToGate({ root, b2a, P }) {
  const init = b2a('onboard', 'init', '--project', 'shop');
  assert.equal(init.code, 0, init.stderr);
  assert.deepEqual([init.json.repos, init.json.missing, init.json.next], [['api', 'web'], [], 'read-repos']);
  const step = (s, status = 'done') => { const r = b2a('onboard', 'step', 'shop', s, status); assert.equal(r.code, 0, r.stderr); return r.json; };
  step('read-repos', 'running');
  const snap = b2a('onboard', 'snapshot', 'shop');
  assert.equal(snap.code, 0, snap.stderr);
  assert.deepEqual(Object.values(snap.json.snapshots).map((x) => x.mode), ['checkout', 'checkout']);
  for (const r of ['api', 'web']) {
    put(path.join(P, `repo-map-${r}.json`), repoMap(r));
    writeRules(P, r);
    const rec = b2a('onboard', 'record-repo', 'shop', r);
    assert.equal(rec.code, 0, rec.stderr);
    assert.match(rec.json.recorded.commit, /^[a-f0-9]{40}$/);
  }
  step('read-repos');
  put(path.join(P, 'system-map.json'), systemMap());
  assert.equal(b2a('onboard', 'check', 'shop').json.valid, true);
  step('system-map');
  writeAdr(P);
  step('decisions');
  assert.match(b2a('onboard', 'compliance', 'shop').json.note, /no compliance frameworks/);
  step('compliance', 'skipped');
  const agents = b2a('onboard', 'agents', 'shop');
  assert.equal(agents.code, 0, agents.stderr);
  assert.deepEqual(agents.json.agents, ['api-developer', 'web-developer']);
  assert.ok(fs.existsSync(path.join(root, '.claude', 'agents', 'api-developer.md')));
  step('agents');
  step('smoke');
  const noSmoke = b2a('onboard', 'gate', 'shop');
  assert.equal(noSmoke.code, 1);
  assert.match(noSmoke.json.errors.join('\n'), /no smoke result for api/);
  assert.equal(b2a('onboard', 'smoke', 'shop', 'api', '--status', 'passed').code, 0);
  assert.equal(b2a('onboard', 'smoke', 'shop', 'web', '--status', 'failed', '--detail', 'push denied').code, 0);
}

