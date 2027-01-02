// Existing projects: onboarding state, recorded commits and watched files, profile checks, manifest and G0,
// staleness, convention precedence and the generated developer profiles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, readFix, write } from './helpers.mjs';
import { git, mkRepo, commit, pkg, repoMap, systemMap, onboarded, writeAdr } from './onboard-helpers.mjs';
import * as pp from '../lib/core/project/project-profile.mjs';
import * as ap from '../lib/core/run/approvals.mjs';
import { checkProfile } from '../lib/core/profiles/catalog.mjs';
import { writeJson, readJson } from '../lib/util/fsutil.mjs';

test('names, step numbers and the profile folder', (t) => {
  assert.throws(() => pp.assertProjectName('Bad Name'), /kebab-case/);
  assert.equal(pp.stepName('2'), 'read-repos');
  assert.equal(pp.stepName(8), 'gate:G0');
  assert.equal(pp.stepName('smoke'), 'smoke');
  assert.throws(() => pp.stepName('9'), /unknown onboarding step/);
  const root = tmpProject(t);
  assert.equal(pp.profileDirFor(root, 'shop'), path.join(root, '.brief2app', 'projects', 'shop'));
  assert.equal(pp.profileDirFor(root, 'shop', { config: { projects: { shop: { profileDir: 'knowledge/shop' } } } }), path.join(root, 'knowledge', 'shop'));
  assert.equal(pp.profileDirFor(root, 'shop', { explicit: '/abs/p', config: { projects: { shop: { profileDir: 'k' } } } }), '/abs/p');
});

test('onboarding state: missing repos reported, steps, recheck, reset and refresh', (t) => {
  const root = tmpProject(t);
  mkRepo(root, 'api', { 'a.txt': 'a' });
  const dir = path.join(root, 'profile');
  assert.throws(() => pp.createOnboarding(root, { project: 'shop', repos: [], profileDir: dir }), /name the project's repos/);
  assert.throws(() => pp.createOnboarding(root, { project: 'shop', repos: ['../x'], profileDir: dir }), /folder name/);
  let s = pp.createOnboarding(root, { project: 'shop', repos: ['api', 'web', 'api'], profileDir: dir });
  assert.deepEqual([s.repos, s.missing, s.steps.repos.status, s.steps.repos.error], [['api', 'web'], ['web'], 'failed', 'missing repos: web']);
  assert.equal(pp.nextStep(s), 'repos');
  assert.ok(fs.existsSync(dir));
  assert.throws(() => pp.createOnboarding(root, { project: 'shop', repos: ['api'], profileDir: dir }), /already being onboarded/);
  assert.throws(() => pp.loadOnboarding(root, 'other'), /not being onboarded/);
  mkRepo(root, 'web', { 'b.txt': 'b' });
  s = pp.recheckRepos(root, pp.loadOnboarding(root, 'shop'));
  assert.deepEqual([s.missing, s.steps.repos.status, s.steps.repos.error], [[], 'done', undefined]);
  assert.equal(pp.nextStep(s), 'read-repos');
  pp.updateStep(root, 'shop', '2', 'running');
  s = pp.updateStep(root, 'shop', 'read-repos', 'failed', { error: 'boom' });
  assert.deepEqual([s.steps['read-repos'].attempts, s.steps['read-repos'].error], [1, 'boom']);
  s = pp.updateStep(root, 'shop', 'read-repos', 'done');
  assert.equal(s.steps['read-repos'].error, undefined);
  for (const st of ['system-map', 'decisions', 'compliance', 'agents', 'smoke', 'gate:G0']) s = pp.updateStep(root, 'shop', st, 'done');
  assert.equal(pp.nextStep(s), null);
  pp.resetSteps(s, ['system-map']);
  assert.deepEqual([s.steps['system-map'].status, s.steps['gate:G0'].status, s.steps['read-repos'].status], ['pending', 'pending', 'done']);
  s.pending = { sha256: 'x', createdAt: 'y' };
  s = pp.startRefresh(root, s, ['web', 'mobile']);
  assert.deepEqual([s.refresh, s.repos, s.missing, s.pending, s.steps.repos.status], [['web', 'mobile'], ['api', 'web', 'mobile'], ['mobile'], undefined, 'failed']);
  assert.equal(s.steps.agents.status, 'pending');
  // --restart replaces the state.
  s = pp.createOnboarding(root, { project: 'shop', repos: ['api'], profileDir: dir, force: true });
  assert.deepEqual(s.repos, ['api']);
});

test('resolveRef, watched digests and recordRepo: origin first, then the branch, then HEAD', (t) => {
  const root = tmpProject(t);
  const dir = mkRepo(root, 'api', { 'package.json': pkg({ b: '2', a: '1' }), '.github/workflows/ci.yml': 'x', '.github/workflows/notes.md': 'n', 'docs/CLAUDE.md': 'd', 'node_modules/p/package.json': pkg({ z: 1 }) });
  const head = git(dir, 'rev-parse', 'HEAD');
  assert.deepEqual(pp.resolveRef(dir, 'main'), { ref: 'main', commit: head });
  assert.deepEqual(pp.resolveRef(dir, 'nope'), { ref: 'HEAD', commit: head });
  git(dir, 'update-ref', 'refs/remotes/origin/main', head);
  assert.equal(pp.resolveRef(dir, 'main').ref, 'origin/main');
  assert.throws(() => pp.resolveRef(path.join(root, 'missing'), 'main'), /cannot resolve/);
  const w = pp.watchedDigests(dir, head);
  assert.deepEqual(Object.keys(w), ['.github/workflows/ci.yml', 'docs/CLAUDE.md', 'package.json#scripts']);
  // Scripts order and other package.json fields do not matter; script changes do.
  const c2 = commit(dir, { 'package.json': JSON.stringify({ name: 'y', scripts: { a: '1', b: '2' } }) });
  assert.equal(pp.watchedDigests(dir, c2)['package.json#scripts'], w['package.json#scripts']);
  const c3 = commit(dir, { 'package.json': '{ not json', 'CLAUDE.md': 'root' });
  const w3 = pp.watchedDigests(dir, c3);
  assert.deepEqual(pp.watchedChanges(w, w3), ['CLAUDE.md added', 'package.json scripts changed']);
  assert.deepEqual(pp.watchedChanges(w3, w), ['CLAUDE.md removed', 'package.json scripts changed']);
  const profile = path.join(root, 'p');
  assert.throws(() => pp.recordRepo(profile, root, 'api'), /repo-map-api.json not found/);
  writeJson(pp.repoMapFile(profile, 'api'), { ...repoMap('api'), repo: 'web' });
  assert.throws(() => pp.recordRepo(profile, root, 'api'), /"repo" is web, expected api/);
  writeJson(pp.repoMapFile(profile, 'api'), repoMap('api'));
  assert.throws(() => pp.recordRepo(profile, root, 'api'), /no snapshot of api: run "onboard snapshot/);
  // The checkout is at c3 (a feature commit), but origin/main is still the first commit: the readers get a
  // detached worktree of origin/main, and the user's checkout is left alone.
  const snap = pp.takeSnapshot(root, 'shop', dir, 'api', { now: new Date('2026-12-26T00:00:00Z') });
  assert.deepEqual([snap.mode, snap.commit, snap.ref, snap.branch], ['worktree', head, 'origin/main', 'main']);
  assert.equal(snap.path, pp.snapshotDir(root, 'shop', 'api'));
  assert.equal(git(snap.path, 'rev-parse', 'HEAD'), head);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), c3);
  assert.deepEqual(pp.takeSnapshot(root, 'shop', dir, 'api').path, snap.path); // reused while still at the commit
  assert.throws(() => pp.recordRepo(profile, root, 'api', { snapshot: { ...snap, branch: 'develop' } }), /defaultBranch is main, but the snapshot read was of develop/);
  assert.throws(() => pp.recordRepo(profile, root, 'api', { snapshot: snap, facts: { commit: c3 } }), /facts of api are from .*run "onboard facts" again/);
  const rec = pp.recordRepo(profile, root, 'api', { snapshot: snap, facts: { commit: head }, now: new Date('2026-12-26T00:00:00Z') });
  // The recorded commit is the snapshot's: what the readers inspected, not the branch resolved again.
  assert.deepEqual([rec.commit, rec.ref, rec.recordedAt], [head, 'origin/main', '2026-12-26T00:00:00.000Z']);
  assert.equal(readJson(pp.repoMapFile(profile, 'api')).recorded.commit, head);
  // A snapshot edited by a reader, or moved, is no longer provable.
  write(path.join(snap.path, 'package.json'), '{}');
  assert.throws(() => pp.recordRepo(profile, root, 'api', { snapshot: snap }), /has local changes/);
  git(snap.path, 'checkout', '-q', '--', 'package.json');
  git(snap.path, 'checkout', '-q', '--detach', c2);
  assert.throws(() => pp.recordRepo(profile, root, 'api', { snapshot: snap }), /moved from/);
  // A moved snapshot is replaced by a fresh worktree at the pinned commit; remove deletes it.
  const again = pp.takeSnapshot(root, 'shop', dir, 'api');
  assert.equal(git(again.path, 'rev-parse', 'HEAD'), head);
  const state = { workspace: root, snapshots: { api: again } };
  assert.deepEqual(pp.removeSnapshots(state), [again.path]);
  assert.equal(fs.existsSync(again.path), false);
  assert.equal(state.snapshots, undefined);
  assert.throws(() => pp.verifySnapshot(again), /is gone/);
  // A clean checkout at the default branch's commit is read in place.
  git(dir, 'update-ref', 'refs/remotes/origin/main', c3);
  assert.equal(pp.takeSnapshot(root, 'shop', dir, 'api').mode, 'checkout');
  assert.notEqual(c3, head);
});

test('detectDefaultBranch: origin/HEAD, else main, else master, else the current branch', (t) => {
  const root = tmpProject(t);
  const dir = mkRepo(root, 'r', { a: '1' });
  assert.equal(pp.detectDefaultBranch(dir), 'main');
  git(dir, 'branch', '-m', 'main', 'master');
  assert.equal(pp.detectDefaultBranch(dir), 'master');
  git(dir, 'branch', '-m', 'master', 'trunk');
  assert.equal(pp.detectDefaultBranch(dir), 'trunk');
  git(dir, 'update-ref', 'refs/remotes/origin/develop', git(dir, 'rev-parse', 'HEAD'));
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop');
  assert.equal(pp.detectDefaultBranch(dir), 'develop');
});

test('profile files and checks: repo maps, system map, ADRs, compliance profile, project config', (t) => {
  const { dir } = onboarded(t);
  write(path.join(dir, 'approvals.jsonl'), '');
  write(path.join(dir, '.git/HEAD'), 'x');
  write(path.join(dir, 'scripts/digest.sh'), '#!/bin/sh\n');
  write(path.join(dir, pp.MANIFEST), '{}');
  assert.deepEqual(pp.profileFiles(dir), ['repo-map-api.json', 'repo-map-web.json', 'rules/api/AGENTS.md', 'rules/api/legacy.md', 'rules/api/modules.md', 'rules/web/AGENTS.md', 'rules/web/legacy.md', 'rules/web/modules.md', 'scripts/digest.sh', 'system-map.json']);
  assert.deepEqual(pp.profileFiles(path.join(dir, 'nope')), []);
  assert.deepEqual(pp.checkProfileFiles(dir, { repos: ['api', 'web'] }), []);
  // Every kind of error at once.
  writeJson(pp.repoMapFile(dir, 'old'), repoMap('old'));
  const web = repoMap('web');
  writeJson(pp.repoMapFile(dir, 'web'), web);
  const sm = systemMap();
  sm.calls.push({ from: 'web', to: 'billing', via: 'http', contract: 'CON-x' });
  sm.flows.push({ ...sm.flows[0] });
  writeJson(path.join(dir, 'system-map.json'), sm);
  writeJson(path.join(dir, 'adr-001.json'), { ...readFix('adr.json'), id: 'ADR-001' });
  writeAdr(dir);
  write(path.join(dir, 'adr', '0002-bad.md'), '---\ntype: adr\nid: ADR-0001\nstatus: maybe\ndate: 2026-12-26\npaths: []\n---\nno title\n');
  write(path.join(dir, 'rules', 'api', 'AGENTS.md'), '# api\n'.repeat(201));
  write(path.join(dir, 'rules', 'api', 'legacy.md'), '---\npaths: []\n---\nx\n');
  write(path.join(dir, 'rules', 'api', 'notes.txt'), 'x');
  write(path.join(dir, 'rules', 'billing', 'x.md'), '---\npaths: [a]\n---\n');
  write(path.join(dir, 'rules', 'web', 'bad.md'), 'no frontmatter');
  writeJson(path.join(dir, 'compliance-profile.json'), { version: 1 });
  write(path.join(dir, 'project-config.yaml'), 'schemaVersion: 1\nbogus: 1\n');
  const errs = pp.checkProfileFiles(dir, { repos: ['api', 'web', 'mobile'] }).join('\n');
  for (const re of [/repo-map-mobile.json missing/, /repo-map-web.json: no recorded commit/, /repo-map-old.json is for a repo that is not in the project/,
    /calls\[1\].to: billing is not a repo of the project/, /repo mobile is missing from repos/, /flow FLOW-001 is listed twice/, /contract CON-x is not in contracts/,
    /adr-001.json: recorded ADRs are MADR Markdown files under adr\//, /adr\/0002-bad.md: frontmatter \/status: must match pattern/, /adr\/0002-bad.md: no "# <title>" heading/,
    /adr\/0002-bad.md: missing the MADR section "## Decision Outcome"/, /adr\/0002-bad.md: an onboarding ADR has source "recorded-from-code"/, /id ADR-0001 is also used by 0001-sessions-in-redis.md/,
    /adr\/index.md is out of date/, /rules\/api\/AGENTS.md: 202 lines; keep it under 200/, /rules\/api\/legacy.md: frontmatter "paths" must list/, /rules\/api\/notes.txt: rules are Markdown files/,
    /rules\/billing\/x.md: rules live in rules\/<repo>\//, /rules\/web\/bad.md: missing YAML frontmatter/, /rules\/api: no rules file has paths "src\/legacy\/\*\*"/, /rules\/mobile\/AGENTS.md missing/,
    /compliance-profile.json: /, /bogus/]) {
    assert.match(errs, re);
  }
  writeJson(pp.repoMapFile(dir, 'web'), { ...web, repo: 'api' });
  fs.rmSync(path.join(dir, 'system-map.json'));
  fs.rmSync(path.join(dir, 'compliance-profile.json'));
  write(path.join(dir, 'repo-map-broken.json'), '{');
  const e2 = pp.checkProfileFiles(dir, { repos: ['api', 'web', 'broken'], config: { compliance: { frameworks: ['SOC2'] } } }).join('\n');
  assert.match(e2, /repo-map-web.json: "repo" is api, expected web/);
  assert.match(e2, /system-map.json missing/);
  assert.match(e2, /compliance-profile.json missing \(step compliance\)/);
  assert.match(e2, /Invalid JSON/);
});

test('profile checks: system-index owns its parts of system-map.json and must match the recorded snapshots', (t) => {
  const { dir } = onboarded(t);
  const sm = systemMap();
  const scriptOwned = Object.fromEntries(['calls', 'contracts', 'dataStores', 'queues', 'deployments', 'jobs', 'dependencyIndex'].map((k) => [k, sm[k] ?? []]));
  const commitOf = (r) => readJson(pp.repoMapFile(dir, r)).recorded.commit;
  const index = { version: 1, project: 'shop', generatedAt: '2026-12-26T00:00:00Z', repos: [{ name: 'api', commit: commitOf('api') }, { name: 'web', commit: commitOf('web') }], tools: [], openapi: [], clientMethods: [], scriptOwned };
  writeJson(path.join(dir, 'system-index.json'), index);
  assert.deepEqual(pp.checkProfileFiles(dir, { repos: ['api', 'web'] }), []);
  writeJson(path.join(dir, 'system-map.json'), { ...sm, dependencyIndex: [] });
  writeJson(path.join(dir, 'system-index.json'), { ...index, repos: [{ name: 'api', commit: 'a'.repeat(40) }] });
  const errs = pp.checkProfileFiles(dir, { repos: ['api', 'web'] }).join('\n');
  assert.match(errs, /system-map.json dependencyIndex differs from system-index.json: the script owns it/);
  assert.match(errs, /system-index.json: api was indexed at a{40}, its repo map was read at/);
  // Before read-repos is reached, rules are not required yet.
  fs.rmSync(path.join(dir, 'rules'), { recursive: true });
  assert.ok(!pp.checkProfileFiles(dir, { repos: ['api', 'web'], upTo: 'repos' }).some((e) => e.includes('rules/')));
  assert.ok(pp.checkProfileFiles(dir, { repos: ['api', 'web'], upTo: 'read-repos' }).some((e) => e.includes('rules/api/AGENTS.md missing')));
});

test('manifest: deterministic, rewritten only on change, diff against the last approval', (t) => {
  const { dir } = onboarded(t);
  const m = pp.buildManifest(dir, { project: 'shop', repos: ['api', 'web'], approvers: ['a@x'] });
  assert.deepEqual(m.repos.map((r) => [r.name, r.path, r.remote, r.defaultBranch]), [['api', 'api', 'example-org/api', 'main'], ['web', 'web', 'example-org/web', 'main']]);
  assert.deepEqual(Object.keys(m.files), ['repo-map-api.json', 'repo-map-web.json', 'rules/api/AGENTS.md', 'rules/api/legacy.md', 'rules/api/modules.md', 'rules/web/AGENTS.md', 'rules/web/legacy.md', 'rules/web/modules.md', 'system-map.json']);
  assert.equal(pp.buildManifest(dir, { project: 'shop', repos: ['api', 'web'] }).approvers, undefined);
  const sha = pp.writeManifest(dir, m);
  const mtime = fs.statSync(path.join(dir, pp.MANIFEST)).mtimeMs;
  assert.equal(pp.writeManifest(dir, pp.buildManifest(dir, { project: 'shop', repos: ['api', 'web'], approvers: ['a@x'] })), sha);
  assert.equal(fs.statSync(path.join(dir, pp.MANIFEST)).mtimeMs, mtime);
  assert.deepEqual(pp.manifestDiff(null, m), { firstApproval: true, added: Object.keys(m.files), removed: [], changed: [], reposMoved: [] });
  assert.equal(pp.lastApprovedData(dir), null);
  ap.recordDecision(dir, { gate: 'G0', decision: 'approve', data: pp.approvalData(m), approver: 'a@x' });
  ap.recordDecision(dir, { gate: 'G0', decision: 'reject', approver: 'a@x' });
  const data = pp.lastApprovedData(dir);
  write(path.join(dir, 'learned-rules.md'), '- tests use a fixed clock\n');
  writeJson(path.join(dir, 'system-map.json'), { ...systemMap(), version: 2 });
  const m2 = pp.buildManifest(dir, { project: 'shop', repos: ['api'] });
  m2.repos[0].commit = 'f'.repeat(40);
  assert.deepEqual(pp.manifestDiff(data, m2), { firstApproval: false, added: ['learned-rules.md'], removed: [], changed: ['system-map.json'], reposMoved: [{ repo: 'api', from: m.repos[0].commit, to: 'f'.repeat(40) }] });
  delete m2.files['repo-map-web.json'];
  assert.deepEqual(pp.manifestDiff(data, m2).removed, ['repo-map-web.json']);
});

test('approverError: only the listed approvers, case-insensitive; none listed means anyone', () => {
  assert.equal(pp.approverError('x@y', []), null);
  assert.equal(pp.approverError('Lead@Example.com', ['lead@example.com']), null);
  assert.match(pp.approverError('dev@example.com', ['lead@example.com']), /not an approver of this project/);
});

test('profileStatus and staleness: approved and current, then changed files, moved and stale repos, new and missing repos', (t) => {
  const { root, dir } = onboarded(t);
  const empty = pp.profileStatus(dir, { workspace: root });
  assert.deepEqual([empty.current, empty.approved], [false, false]);
  assert.match(empty.reasons[0], /no project profile/);
  write(path.join(dir, pp.MANIFEST), '{');
  assert.match(pp.profileStatus(dir, { workspace: root }).reasons[0], /Invalid JSON/);
  write(path.join(dir, pp.MANIFEST), '{}');
  assert.match(pp.profileStatus(dir, { workspace: root }).reasons[0], /project-profile.json: /);
  const m = pp.buildManifest(dir, { project: 'shop', repos: ['api', 'web'] });
  pp.writeManifest(dir, m);
  assert.match(pp.profileStatus(dir, { workspace: root }).reasons.join('\n'), /G0: G0 has no decision/);
  ap.recordDecision(dir, { gate: 'G0', decision: 'approve_with_changes', data: { ...pp.approvalData(m), rerun: ['system-map'] }, approver: 'a' });
  const awc = pp.profileStatus(dir, { workspace: root });
  assert.deepEqual([awc.current, awc.approved], [false, false]);
  assert.match(awc.reasons[0], /approved with changes \(re-run: system-map\)/);
  ap.recordDecision(dir, { gate: 'G0', decision: 'approve_with_changes', approver: 'a' });
  assert.match(pp.profileStatus(dir, { workspace: root }).reasons[0], /re-run: the named steps/);
  ap.recordDecision(dir, { gate: 'G0', decision: 'approve', data: pp.approvalData(m), approver: 'a' });
  const ok = pp.profileStatus(dir, { workspace: root, expectedRepos: ['api', 'web'] });
  assert.deepEqual([ok.current, ok.approved, ok.reasons, ok.project], [true, true, [], 'shop']);
  // A commit that changes no watched file moves the repo but keeps the profile current.
  const moved = commit(path.join(root, 'web'), { 'README.md': 'changed\n' });
  const s1 = pp.profileStatus(dir, { workspace: root });
  assert.equal(s1.current, true);
  assert.deepEqual(s1.moved.map((x) => [x.repo, x.to]), [['web', moved]]);
  // Changed package scripts, a new CLAUDE.md, a new repo, a missing repo, an edited and an extra profile file.
  commit(path.join(root, 'api'), { 'package.json': pkg({ test: 'vitest' }), 'src/CLAUDE.md': 'x' });
  fs.renameSync(path.join(root, 'web'), path.join(root, 'web-moved'));
  write(path.join(dir, 'notes.md'), 'x');
  writeJson(path.join(dir, 'system-map.json'), { ...systemMap(), version: 3 });
  const s2 = pp.profileStatus(dir, { workspace: root, expectedRepos: ['api', 'web', 'mobile'] });
  assert.equal(s2.current, false);
  assert.deepEqual(s2.stale.map((x) => [x.repo, x.changes]), [['api', ['package.json scripts changed', 'src/CLAUDE.md added']]]);
  assert.deepEqual([s2.missing, s2.newRepos], [['web'], ['mobile']]);
  const reasons = s2.reasons.join('\n');
  for (const re of [/system-map.json changed since G0/, /notes.md is not in the approved profile/, /repo api is stale: package.json scripts changed; src\/CLAUDE.md added/, /repo web is missing/, /repo mobile is in the project but not in the profile/]) assert.match(reasons, re);
  fs.rmSync(path.join(dir, 'system-map.json'));
  assert.match(pp.profileStatus(dir, { workspace: root }).reasons.join('\n'), /system-map.json was removed since G0/);
  // A repo whose history cannot be read is stale with the reason.
  const bad = pp.staleness({ repos: [{ name: 'x', path: 'api', defaultBranch: 'main', commit: 'a'.repeat(40), watched: {} }] }, { workspace: root, git: () => { throw new Error('no git'); } });
  assert.match(bad.stale[0].changes[0], /cannot resolve main or HEAD/);
});

test('conventionFor: folder (most specific), then repo, then org; preferred format for new files', () => {
  const map = repoMap('api');
  assert.deepEqual(pp.conventionFor(map, 'src/legacy/routes/a.ts').source, 'folder');
  assert.equal(pp.conventionFor(map, 'src/legacy/routes/a.ts').path, 'src/legacy/**');
  assert.equal(pp.conventionFor(map, 'src/orders/service.ts').source, 'repo');
  const fresh = pp.conventionFor(map, 'src/billing/new.ts', { newFile: true });
  assert.deepEqual([fresh.source, fresh.path, fresh.preferredForNewFiles], ['folder', 'src/modules/**', true]);
  assert.equal(pp.conventionFor(null, 'x').source, 'org');
  // Two folders match: the longer path wins; for a new file a tie goes to the preferred one.
  map.conventions.folders.push({ path: 'src/modules/payments/**', convention: { tests: 'vitest' } }, { path: 'src/modules/**', convention: { tests: 'old' } });
  assert.deepEqual(pp.conventionFor(map, 'src/modules/payments/a.ts').convention, { tests: 'vitest' });
  assert.equal(pp.conventionFor(map, 'src/modules/x.ts', { newFile: true }).preferredForNewFiles, true);
  const plain = { ...map, conventions: { repo: map.conventions.repo } };
  assert.equal(pp.conventionFor(plain, 'src/a.ts', { newFile: true }).source, 'repo');
});

test('developer profiles: valid generated <repo>-developer with conventions and precedence; hand-written kept', (t) => {
  const { root, dir } = onboarded(t);
  const text = pp.renderDeveloper(repoMap('api'), { project: 'shop', profileDir: dir, config: { compliance: { frameworks: ['SOC2'] } } });
  const r = checkProfile(text, 'api-developer.md', { plugin: false });
  assert.deepEqual(r.errors, []);
  assert.equal(r.profile.name, 'api-developer');
  for (const s of [pp.DEV_MARKER, '## Your repo', 'folder convention for the file, then the repo convention, then the org config', '`src/modules/**` (preferred for new files)',
    'tests: the project mocha for src/legacy; the org config wants jest everywhere', 'unit: `npx jest --findRelatedTests {files}`', 'ci-success (aggregate) (required)',
    'Known local failure, not caused by you: test/int/payments.test.ts', 'Flaky: src/orders/__tests__/expiry.test.ts', "the org's frameworks apply (SOC2)", 'You are a Developer at brief2app']) {
    assert.ok(text.includes(s), s);
  }
  const bare = { ...repoMap('web'), commands: {}, affectedTests: [], ciChecks: [], orgConfigGaps: [], flakyTests: [], ports: [], claudeMd: [], conventions: { repo: { layout: 'flat' } }, testBaseline: { recordedAt: '2026-12-26T00:00:00Z', knownLocalFailures: [] }, stack: { languages: ['TS'] } };
  delete bare.remote;
  const t2 = pp.renderDeveloper(bare, { project: 'shop', profileDir: dir });
  assert.ok(t2.includes('none recorded') && t2.includes('No known local failures.'));
  assert.throws(() => pp.renderDeveloper(bare, { project: 'shop', profileDir: dir, baseText: 'no frontmatter' }), /missing frontmatter/);
  const hand = write(path.join(root, '.claude', 'agents', 'web-developer.md'), '---\nname: web-developer\n---\nmine\n');
  const out = pp.writeDevelopers({ root, profileDir: dir, project: 'shop', repos: ['api', 'web', 'mobile'] });
  assert.deepEqual([out.written, out.kept, out.errors], [[path.join(root, '.claude', 'agents', 'api-developer.md'), path.join(root, '.opencode', 'agents', 'api-developer.md'), path.join(root, '.opencode', 'agents', 'web-developer.md')], [hand], ['repo-map-mobile.json missing']], 'both CLIs get each profile; the hand-written Claude Code copy stays');
  // Regeneration overwrites a generated profile.
  assert.deepEqual(pp.writeDevelopers({ root, profileDir: dir, project: 'shop', repos: ['api'] }).written.length, 2);
  const longDesc = { ...repoMap('api'), stack: { languages: ['x'.repeat(400)] } };
  assert.ok(checkProfile(pp.renderDeveloper(longDesc, { project: 'shop', profileDir: dir }), 'f', { plugin: false }).errors.length === 0);
});

test('developer profile errors are reported, not written', (t) => {
  const { root, dir } = onboarded(t);
  writeJson(pp.repoMapFile(dir, 'web'), { ...repoMap('web'), repo: '---' });
  const out = pp.writeDevelopers({ root, profileDir: dir, project: 'shop', repos: ['web'] });
  assert.equal(out.written.length, 0);
  assert.match(out.errors[0], /name must be kebab-case/);
});

test('complianceControls: every org framework applies; applicable and not applicable controls listed', () => {
  const c = pp.complianceControls(readFix('compliance-profile.json'), { compliance: { frameworks: ['SOC2', 'GDPR'] } });
  assert.deepEqual(c.frameworks, ['SOC2', 'GDPR']);
  assert.ok(c.applicable.length > 0 && c.agents.length > 0);
  assert.ok(c.applicable.every((x) => x.id && x.agent.startsWith('compliance-') && x.clauses.length));
  assert.ok(c.notApplicable.every((x) => x.reason));
  assert.deepEqual(pp.complianceControls(readFix('compliance-profile.json'), {}).applicable, []);
});
