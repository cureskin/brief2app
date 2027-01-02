// Workspace onboarding through the CLI: --all with its skips and exclusions, per-repo status, new repos, adding repos one at a
// time (links appear with the second repo), the org config proposal, and the warning about new repos.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { write, FIX, tmpProject, cli } from './helpers.mjs';
import { mkRepo, pkg, git, commit, ENGINES_OFF, put, repoMap, writeRules } from './onboard-helpers.mjs';
import { workspaceOf, driveRound, jsonOf, stateOf } from './workspace-helpers.mjs';
import { discoverRepos, selfReason, newRepoWarnings, workspaceDrift } from '../lib/core/project/workspace.mjs';
import * as pp from '../lib/core/project/project-profile.mjs';

const CALL_WEB_API = { from: 'web', to: 'api', via: 'http', description: 'GET /orders' };
const CALL_WORKER_API = { from: 'worker', to: 'api', via: 'queue', description: 'order events' };

test('discoverRepos: git repos side by side; the plugin fork, folders that are not repos and --exclude are left out with a reason; the knowledge repo stays', (t) => {
  const { root } = workspaceOf(t);
  const found = discoverRepos(root, { exclude: ['worker', 'ghost'] });
  assert.deepEqual(found.repos, ['api', 'devops-workflows', 'web']);
  assert.deepEqual(found.excluded, [{ name: 'worker', reason: 'excluded with --exclude' }]);
  assert.deepEqual(found.skipped.map((s) => s.name), ['brief2app', 'notes', 'ghost']);
  assert.match(found.skipped[0].reason, /own checkout: its remote acme-fork\/brief2app is a fork of the self-improvement target flashsprintsolutions\/brief2app/);
  assert.equal(found.skipped[1].reason, 'not a git repo');
  assert.match(found.skipped[2].reason, /not in the workspace/);
  assert.ok(!found.skipped.some((s) => s.name.startsWith('.')), 'hidden folders are not folders of the workspace');
});

test('selfReason: the plugin itself, a checkout named brief2app, the target itself or a fork of it; org selfImprove.target decides', (t) => {
  const { root } = workspaceOf(t);
  const plugin = path.resolve(import.meta.dirname, '..');
  assert.match(selfReason(plugin, { target: null, pluginName: 'brief2app' }), /the plugin itself/);
  const copy = path.join(root, 'plugin-copy');
  write(path.join(copy, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'brief2app' }));
  assert.match(selfReason(copy, { pluginName: 'brief2app', pluginRoot: '/elsewhere' }), /a checkout of the plugin repo/);
  const upstream = mkRepo(root, 'tool', { 'a.txt': 'a' });
  git(upstream, 'remote', 'add', 'upstream', 'https://github.com/acme/brief2app.git');
  assert.match(selfReason(upstream, { target: 'acme/brief2app', pluginName: 'x', pluginRoot: '/elsewhere' }), /is the self-improvement target/);
  assert.equal(selfReason(upstream, { target: 'other/thing', pluginName: 'x', pluginRoot: '/elsewhere' }), null);
  assert.equal(selfReason(path.join(root, 'api'), { target: 'flashsprintsolutions/brief2app', pluginName: 'brief2app' }), null);
  // The org's own self-improvement target is honoured: a repo of that name is the plugin fork even under another name.
  const cfg = { selfImprove: { target: 'github:acme/tool' } };
  git(upstream, 'remote', 'add', 'origin', 'git@github.com:me/tool.git');
  const found = discoverRepos(root, { config: cfg });
  assert.match(found.skipped.find((s) => s.name === 'tool').reason, /a fork of the self-improvement target acme\/tool/);
});

test('onboard init --all: every git repo, the plugin fork and non-repos skipped with reasons, excluded ones listed, repos in the state', (t) => {
  const { root, b2a } = workspaceOf(t);
  const r = b2a('onboard', 'init', '--project', 'shop', '--all', '--exclude', 'worker');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([r.json.all, r.json.repos, r.json.missing, r.json.next], [true, ['api', 'devops-workflows', 'web'], [], 'read-repos']);
  assert.deepEqual(r.json.excluded, [{ name: 'worker', reason: 'excluded with --exclude' }]);
  assert.deepEqual(r.json.skipped.map((s) => s.name), ['brief2app', 'notes']);
  assert.match(r.json.note, /org knowledge repo too/);
  assert.deepEqual(Object.values(r.json.repoStatus).map((x) => x.status), ['pending', 'pending', 'pending']);
  const state = stateOf(root);
  assert.deepEqual([state.all, state.exclude, state.skipped.length], [true, ['worker'], 2]);
  // The same command resumes; --all again is refused (new repos are added, not re-discovered).
  assert.equal(b2a('onboard', 'init', '--project', 'shop').json.resumed, true);
  assert.match(b2a('onboard', 'init', '--project', 'shop', '--all').stderr, /--add-new/);
  // Flag combinations.
  assert.match(b2a('onboard', 'init', '--project', 'other', '--all', '--repos', 'api').stderr, /do not combine/);
  assert.match(b2a('onboard', 'init', '--project', 'other', '--add', 'api', '--add-new').stderr, /not both/);
  assert.match(b2a('onboard', 'init', '--project', 'other', '--exclude', 'api').stderr, /--exclude goes with --all or --add-new/);
});

test('--all with no git repo in the workspace fails clearly, naming what was skipped', (t) => {
  const root = tmpProject(t);
  write(path.join(root, 'notes', 'a.txt'), 'a\n');
  write(path.join(root, '.brief2app', 'org-config.yaml'), `schemaVersion: 1\n${ENGINES_OFF}`);
  const r = cli(root, ['onboard', 'init', '--project', 'shop', '--all']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /--all found no git repos side by side in .* \(skipped: notes: not a git repo\)/);
  assert.equal(fs.existsSync(path.join(root, '.brief2app', 'onboarding')), false, 'nothing was started');
});

test('status: per-repo progress with the commit and time it was onboarded; new repos of an --all project and excluded ones apart', (t) => {
  const ws = workspaceOf(t);
  const { root, b2a } = ws;
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--all', '--exclude', 'worker,devops-workflows').code, 0);
  const s0 = b2a('onboard', 'status', 'shop').json;
  assert.deepEqual(s0.repos, ['api', 'web']);
  assert.deepEqual(s0.newRepos, []);
  assert.deepEqual(s0.excluded.map((x) => x.name), ['devops-workflows', 'worker']);
  assert.deepEqual(s0.skipped.map((x) => x.name), ['brief2app', 'notes']);

  const gate = driveRound(ws, ['api', 'web'], { calls: [CALL_WEB_API], first: true });
  assert.equal(gate.links.total, 1);
  const s1 = b2a('onboard', 'status', 'shop').json;
  for (const r of ['api', 'web']) {
    assert.equal(s1.repoStatus[r].status, 'done');
    assert.match(s1.repoStatus[r].commit, /^[a-f0-9]{40}$/);
    assert.ok(Date.parse(s1.repoStatus[r].onboardedAt));
    assert.equal(s1.repoStatus[r].runtime, 'claude-code');
  }
  assert.equal(s1.steps.find((x) => x.step === 'agents').runtime, 'claude-code');

  // A repo cloned later is new, an excluded one is not; once added, it is no longer new.
  mkRepo(root, 'billing', { 'package.json': pkg({ test: 'jest' }) });
  const s2 = b2a('onboard', 'status', 'shop').json;
  assert.deepEqual(s2.newRepos, ['billing']);
  assert.match(s2.newReposNote, /--add-new/);
  assert.deepEqual(s2.excluded.map((x) => x.name), ['devops-workflows', 'worker']);
  assert.deepEqual(workspaceDrift(root, stateOf(root)).newRepos, ['billing']);
  const added = b2a('onboard', 'init', '--project', 'shop', '--add-new');
  assert.equal(added.code, 0, added.stderr);
  assert.deepEqual([added.json.added, added.json.refresh, added.json.next], [['billing'], ['billing'], 'read-repos']);
  assert.deepEqual(b2a('onboard', 'status', 'shop').json.newRepos, []);
  const billing = b2a('onboard', 'status', 'shop').json.repoStatus.billing;
  assert.deepEqual([billing.status, billing.runtime, 'commit' in billing], ['pending', 'claude-code', false]);
  const rd = driveRound(ws, ['billing'], { calls: [CALL_WEB_API] });
  assert.deepEqual(rd.diff.reposAdded.map((x) => x.repo), ['billing']);
  // Nothing new left: a clear no-op.
  const none = b2a('onboard', 'init', '--project', 'shop', '--add-new');
  assert.deepEqual([none.code, none.json.added, none.json.note], [0, [], 'no new repos in the workspace: nothing to do']);
  // --add-new can leave a folder out for good.
  mkRepo(root, 'scratch', { 'a.txt': 'a' });
  const left = b2a('onboard', 'init', '--project', 'shop', '--add-new', '--exclude', 'scratch');
  assert.deepEqual([left.json.added, left.json.note], [[], 'no new repos in the workspace: nothing to do']);
  assert.deepEqual(b2a('onboard', 'status', 'shop').json.excluded.map((x) => x.name), ['devops-workflows', 'scratch', 'worker']);
  // A project that did not start with --all has no new repos to report.
  assert.equal('newRepos' in b2a('onboard', 'init', '--project', 'solo', '--repos', 'api').json, false);
  assert.equal('newRepos' in b2a('onboard', 'status', 'solo').json, false);
});

test('adding repos one at a time: only the new repo is read, links appear with the second repo, G0 shows the new repo and the changed links, the org file follows after approval', (t) => {
  const ws = workspaceOf(t);
  const { root, b2a, orgFile } = ws;
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--repos', 'api').code, 0);

  // Round 1: one repo, no links yet; the org file is proposed, then updated in place only by the approval.
  const orgBefore = fs.readFileSync(orgFile, 'utf8');
  const g1 = driveRound(ws, ['api'], { approve: false, first: true });
  assert.equal(g1.links.total, 0);
  assert.deepEqual([g1.orgConfig.kind, g1.orgConfig.changed, g1.orgConfig.file], ['local', true, orgFile]);
  assert.match(g1.orgConfig.diff, /\+ {4}repos: \[api\]/);
  assert.equal(fs.readFileSync(orgFile, 'utf8'), orgBefore, 'G0 shows the diff, nothing is written yet');
  const ok1 = b2a('onboard', 'approve', 'shop');
  assert.equal(ok1.json.orgConfig.status, 'updated');
  assert.match(fs.readFileSync(orgFile, 'utf8'), /repos: \[api\]/);
  assert.deepEqual(b2a('onboard', 'status', 'shop').json.repoStatus.api.status, 'done');

  // Round 2: add web. Only web is read; api keeps its map; links appear (one repo has nothing to link to).
  const add2 = b2a('onboard', 'add', 'shop', 'web');
  assert.equal(add2.code, 0, add2.stderr);
  assert.deepEqual([add2.json.added, add2.json.refresh, add2.json.repos, add2.json.next], [['web'], ['web'], ['api', 'web'], 'read-repos']);
  assert.equal(add2.json.repoStatus.api.status, 'done');
  assert.equal(add2.json.repoStatus.web.status, 'pending');
  const apiMap = fs.readFileSync(path.join(ws.P, 'repo-map-api.json'), 'utf8');
  const g2 = driveRound(ws, ['web'], { calls: [CALL_WEB_API], approve: false });
  assert.equal(fs.readFileSync(path.join(ws.P, 'repo-map-api.json'), 'utf8'), apiMap, 'the repos already onboarded are kept');
  assert.deepEqual(g2.diff.reposAdded.map((x) => x.repo), ['web']);
  assert.deepEqual(g2.diff.reposMoved, []);
  assert.deepEqual(g2.diff.added.filter((f) => f.startsWith('repo-map-')), ['repo-map-web.json']);
  assert.equal(g2.links.total, 1);
  assert.deepEqual(g2.links.added, [{ from: 'web', to: 'api', kind: 'calls-http', via: 'GET /orders' }]);
  assert.deepEqual(g2.links.removed, []);
  assert.match(g2.orgConfig.diff, /\+ {4}repos: \[api, web\]|-\s+repos: \[api\]/);
  assert.match(g2.orgConfig.diff, /\+ {6}- from: web/);
  assert.equal(b2a('onboard', 'approve', 'shop').json.orgConfig.status, 'updated');
  const org2 = fs.readFileSync(orgFile, 'utf8');
  assert.match(org2, /approvers: .*\n {4}repos: \[api, web\]\n {4}links:\n {6}- from: web\n {8}to: api\n {8}kind: calls-http\n {8}via: GET \/orders\n/);

  // A repeat add is a no-op; a folder that does not exist (or is not a repo) is reported missing and nothing changes.
  const again = b2a('onboard', 'add', 'shop', 'web');
  assert.deepEqual([again.code, again.json.added, again.json.already], [0, [], ['web']]);
  assert.match(again.json.note, /web is already onboarded: nothing to do/);
  const before = fs.readFileSync(path.join(root, '.brief2app', 'onboarding', 'shop', 'state.json'), 'utf8');
  for (const name of ['ghost', 'notes']) {
    const miss = b2a('onboard', 'add', 'shop', name);
    assert.equal(miss.code, 1);
    assert.deepEqual([miss.json.added, miss.json.missing], [[], [name]]);
    assert.match(miss.json.error, /nothing was cloned or changed/);
  }
  assert.equal(fs.readFileSync(path.join(root, '.brief2app', 'onboarding', 'shop', 'state.json'), 'utf8'), before);
  assert.ok(!fs.existsSync(path.join(root, 'ghost')), 'nothing is cloned');
  assert.match(b2a('onboard', 'add', 'shop').stderr, /onboard add <project> <repo>/);

  // Round 3: a third repo, through init --add; only its link is new in the diff.
  const add3 = b2a('onboard', 'init', '--project', 'shop', '--add', 'worker,web');
  assert.deepEqual([add3.json.added, add3.json.already, add3.json.refresh], [['worker'], ['web'], ['worker']]);
  const g3 = driveRound(ws, ['worker'], { calls: [CALL_WEB_API, CALL_WORKER_API] });
  assert.deepEqual(g3.diff.reposAdded.map((x) => x.repo), ['worker']);
  assert.equal(g3.links.total, 2);
  assert.deepEqual(g3.links.added.map((l) => `${l.from}>${l.to}:${l.kind}`), ['worker>api:queue']);
  assert.deepEqual(g3.links.removed, []);
  const state = stateOf(root);
  assert.deepEqual(state.repos, ['api', 'web', 'worker']);
  assert.deepEqual(Object.values(state.repoStatus).map((x) => x.status), ['done', 'done', 'done']);
  assert.match(fs.readFileSync(orgFile, 'utf8'), /repos: \[api, web, worker\]/);
  assert.deepEqual(b2a('onboard', 'links', 'shop').json.links.map((l) => `${l.from}>${l.to}`), ['web>api', 'worker>api']);
  // The profile stays current: init-run in existing-project mode works with the grown project.
  assert.equal(b2a('onboard', 'stale', 'shop').json.current, true);
  const run = b2a('init-run', '--brief', path.join(FIX, 'brief.md'), '--project', 'shop');
  assert.equal(run.code, 0, run.stderr);
});

test('add to a project onboarded elsewhere (profile only), and before G0 was approved the unread repos are worked on with the new one', (t) => {
  const ws = workspaceOf(t);
  const { root, b2a } = ws;
  assert.equal(b2a('onboard', 'add', 'shop', 'web').code, 1, 'no onboarding and no approved profile to add to');
  assert.match(b2a('onboard', 'add', 'shop', 'web').stderr, /onboard it first/);
  // Before approval: api is not read yet, so a second repo is worked on together with it.
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--repos', 'api').code, 0);
  const add = b2a('onboard', 'add', 'shop', 'web');
  assert.deepEqual([add.json.added, add.json.refresh], [['web'], ['api', 'web']]);
  driveRound(ws, ['api', 'web'], { calls: [CALL_WEB_API], first: true });
  // The workspace that did not onboard the project: the approved profile is enough to add to.
  fs.rmSync(path.join(root, '.brief2app', 'onboarding'), { recursive: true });
  const elsewhere = b2a('onboard', 'add', 'shop', 'worker');
  assert.equal(elsewhere.code, 0, elsewhere.stderr);
  assert.deepEqual([elsewhere.json.added, elsewhere.json.refresh, elsewhere.json.repos], [['worker'], ['worker'], ['api', 'web', 'worker']]);
  assert.equal(elsewhere.json.repoStatus.api.status, 'done');
  assert.match(elsewhere.json.repoStatus.api.commit, /^[a-f0-9]{40}$/);
});

test('newRepoWarnings: once per place and set of new repos, only for --all projects', (t) => {
  const ws = workspaceOf(t);
  const { root, b2a } = ws;
  assert.deepEqual(newRepoWarnings(root, { surface: 'session-start' }), [], 'no onboarding yet');
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--all', '--exclude', 'worker,devops-workflows').code, 0);
  assert.equal(b2a('onboard', 'init', '--project', 'solo', '--repos', 'api').code, 0);
  assert.deepEqual(newRepoWarnings(root, { surface: 'session-start' }), []);
  mkRepo(root, 'billing', { 'a.txt': 'a' });
  const first = newRepoWarnings(root, { surface: 'session-start' });
  assert.equal(first.length, 1);
  assert.match(first[0], /^WARN onboarding: project shop has 1 new repo in the workspace, not onboarded yet: billing\. .*--add-new/);
  assert.deepEqual(newRepoWarnings(root, { surface: 'session-start' }), [], 'the same set is not repeated in the same place');
  assert.equal(newRepoWarnings(root, { surface: 'init-run' }).length, 1, 'another place warns for it once');
  assert.equal(newRepoWarnings(root, { surface: 'pr-digest', project: 'solo' }).length, 0);
  assert.equal(newRepoWarnings(root, { surface: 'pr-digest', project: 'shop' }).length, 1);
  mkRepo(root, 'payments', { 'a.txt': 'a' });
  assert.match(newRepoWarnings(root, { surface: 'session-start' })[0], /2 new repos .*billing, payments/, 'a different set warns again');
  assert.deepEqual(stateOf(root).notified, { 'session-start': ['billing', 'payments'], 'init-run': ['billing'], 'pr-digest': ['billing'] });
  // init-run in a project folder shows it (its own place), once.
  const run = b2a('init-run', '--brief', path.join(FIX, 'brief.md'));
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.json.warnings.filter((w) => /new repos/.test(w)).length, 1);
  assert.match(run.json.warnings.find((w) => /new repos/.test(w)), /billing, payments/);
  // A state that cannot be read gives no line instead of an error.
  fs.writeFileSync(path.join(root, '.brief2app', 'onboarding', 'shop', 'state.json'), '{bad');
  assert.deepEqual(newRepoWarnings(root, { surface: 'pr-digest' }), []);
  assert.deepEqual(newRepoWarnings(path.join(root, 'nowhere'), { surface: 'pr-digest' }), []);
});

test('--exclude on a running --all project leaves a folder out for good', (t) => {
  const { root, b2a } = workspaceOf(t);
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--all').code, 0);
  assert.ok(stateOf(root).repos.includes('worker'));
  mkRepo(root, 'scratch', { 'a.txt': 'a' });
  const r = b2a('onboard', 'init', '--project', 'shop', '--exclude', 'scratch');
  assert.equal(r.json.resumed, true);
  assert.deepEqual(stateOf(root).exclude, ['scratch']);
  const s = b2a('onboard', 'status', 'shop').json;
  assert.deepEqual([s.newRepos, s.excluded.map((x) => x.name)], [[], ['scratch']]);
});

test('legacy state without per-repo status gets one: done for an approved profile, as far as the snapshot for a running one', (t) => {
  const ws = workspaceOf(t);
  const { root } = ws;
  assert.equal(ws.b2a('onboard', 'init', '--project', 'shop', '--repos', 'api,web').code, 0);
  const file = path.join(root, '.brief2app', 'onboarding', 'shop', 'state.json');
  const state = jsonOf(file);
  delete state.repoStatus;
  fs.writeFileSync(file, JSON.stringify(state));
  assert.deepEqual(Object.values(pp.loadOnboarding(root, 'shop').repoStatus).map((x) => x.status), ['pending', 'pending']);
  assert.equal(ws.b2a('onboard', 'snapshot', 'shop', 'api').code, 0);
  fs.writeFileSync(file, JSON.stringify({ ...jsonOf(file), repoStatus: undefined }));
  assert.deepEqual(Object.values(pp.loadOnboarding(root, 'shop').repoStatus).map((x) => x.status), ['snapshot', 'pending']);
  fs.writeFileSync(file, JSON.stringify({ ...jsonOf(file), repoStatus: undefined, status: 'approved' }));
  assert.deepEqual(Object.values(pp.loadOnboarding(root, 'shop').repoStatus).map((x) => x.status), ['done', 'done']);
});

test('link corrections of the system mapper: validated with the profile, applied to the links, never able to add one', (t) => {
  const ws = workspaceOf(t);
  const { b2a, P } = ws;
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--repos', 'api,web').code, 0);
  driveRound(ws, ['api', 'web'], { calls: [CALL_WEB_API, { from: 'web', to: 'api', via: 'queue', description: 'q' }], approve: false, first: true });
  assert.equal(b2a('onboard', 'links', 'shop').json.links.length, 2);
  const file = path.join(P, 'link-corrections.json');
  const key = { from: 'web', to: 'api', kind: 'queue', via: 'q' };
  fs.writeFileSync(file, JSON.stringify({ version: 1, corrections: [{ ...key, action: 'remove', reason: 'the queue is not used' }] }));
  const gate = b2a('onboard', 'gate', 'shop');
  assert.equal(gate.code, 0, gate.stderr);
  assert.deepEqual([gate.json.links.total, gate.json.links.corrected], [1, 1]);
  fs.writeFileSync(file, JSON.stringify({ version: 1, corrections: [{ ...key, via: 'nope', action: 'remove', reason: 'invented' }] }));
  const bad = b2a('onboard', 'check', 'shop');
  assert.equal(bad.code, 1);
  assert.match(bad.json.errors.join('\n'), /never adds one/);
  assert.equal(b2a('onboard', 'links', 'shop').code, 1);
  assert.equal(b2a('onboard', 'org-config', 'shop').code, 1);
  fs.writeFileSync(file, '{"version":1,"corrections":[{"from":"web"}]}');
  assert.match(b2a('onboard', 'check', 'shop').json.errors.join('\n'), /link-corrections.json/);
});

test('onboard org-config: the proposal as files and as output, with no write to the org config', (t) => {
  const ws = workspaceOf(t);
  const { b2a, orgFile, root } = ws;
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--repos', 'api,web').code, 0);
  driveRound(ws, ['api', 'web'], { calls: [CALL_WEB_API], approve: false, first: true });
  const before = fs.readFileSync(orgFile, 'utf8');
  const r = b2a('onboard', 'org-config', 'shop');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([r.json.kind, r.json.changed, r.json.repos, r.json.links.length], ['local', true, ['api', 'web'], 1]);
  assert.match(r.json.note, /never pushes/);
  assert.match(fs.readFileSync(path.join(root, '.brief2app', 'onboarding', 'shop', 'org-config.proposal.diff'), 'utf8'), /\+ {4}links:/);
  assert.equal(fs.readFileSync(orgFile, 'utf8'), before);
  // Approving with changes or rejecting does not touch the org config.
  assert.equal(b2a('onboard', 'approve', 'shop', '--decision', 'reject', '--comment', 'no').code, 0);
  assert.equal(fs.readFileSync(orgFile, 'utf8'), before);
});

test('system-index after an add: the repos outside the round get their snapshot and facts back at the commit they were read at, by script', (t) => {
  const ws = workspaceOf(t);
  const { root, b2a, P } = ws;
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--repos', 'api').code, 0);
  driveRound(ws, ['api'], { first: true });
  const apiCommit = git(path.join(root, 'api'), 'rev-parse', 'HEAD');
  assert.equal(b2a('onboard', 'snapshot', 'shop', '--remove').code, 0, 'the finish step removes the snapshots');
  fs.rmSync(path.join(root, '.brief2app', 'onboarding', 'shop', 'facts'), { recursive: true, force: true });
  commit(path.join(root, 'api'), { 'src/later.ts': 'later\n' }, 'moved on after onboarding');
  assert.notEqual(git(path.join(root, 'api'), 'rev-parse', 'HEAD'), apiCommit);

  assert.equal(b2a('onboard', 'add', 'shop', 'web').code, 0);
  assert.deepEqual(Object.keys(b2a('onboard', 'snapshot', 'shop').json.snapshots), ['web']);
  assert.deepEqual(Object.keys(b2a('onboard', 'facts', 'shop').json.facts), ['web']);
  const index = b2a('onboard', 'system-index', 'shop');
  assert.equal(index.code, 0, index.stderr);
  assert.deepEqual(jsonOf(path.join(P, 'system-map.json')).repos.map((r) => r.name), ['api', 'web']);
  const facts = jsonOf(path.join(root, '.brief2app', 'onboarding', 'shop', 'facts', 'api.json'));
  assert.equal(facts.commit, apiCommit, 'api is indexed at the commit it was read at, not at its newer head');
  const snap = stateOf(root).snapshots.api;
  assert.deepEqual([snap.commit, snap.mode], [apiCommit, 'worktree']);
  assert.ok(!fs.existsSync(path.join(snap.path, 'src', 'later.ts')));
  assert.equal(stateOf(root).repoStatus.api.status, 'done', 'no reader work is repeated: the status of api is kept');
  // A recorded commit the clone lost is a clear error, not a silent index of another commit.
  assert.throws(() => pp.takeSnapshot(root, 'shop', path.join(root, 'api'), 'api', { commit: '0'.repeat(40) }), /recorded commit 0{40} is not in this clone any more/);
});

test('system-index in a workspace that holds only the approved profile: the old repos are rebuilt from their recorded commits', (t) => {
  const ws = workspaceOf(t);
  const { root, b2a } = ws;
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--repos', 'api,web').code, 0);
  driveRound(ws, ['api', 'web'], { calls: [CALL_WEB_API], first: true });
  fs.rmSync(path.join(root, '.brief2app', 'onboarding'), { recursive: true });
  assert.equal(b2a('onboard', 'add', 'shop', 'worker').code, 0);
  b2a('onboard', 'snapshot', 'shop');
  b2a('onboard', 'facts', 'shop');
  const index = b2a('onboard', 'system-index', 'shop');
  assert.equal(index.code, 0, index.stderr);
  assert.deepEqual(jsonOf(path.join(ws.P, 'system-map.json')).repos.map((r) => r.name), ['api', 'web', 'worker']);
});

test('adding a repo before G0 keeps a repo that was read but not smoke-tested in the round, without reading it again; G0 needs its smoke result and approval finishes it', (t) => {
  const ws = workspaceOf(t);
  const { root, b2a, P } = ws;
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--repos', 'api').code, 0);
  assert.equal(b2a('onboard', 'snapshot', 'shop').code, 0);
  assert.equal(b2a('onboard', 'facts', 'shop').code, 0);
  put(path.join(P, 'repo-map-api.json'), repoMap('api'));
  writeRules(P, 'api');
  assert.equal(b2a('onboard', 'record-repo', 'shop', 'api').code, 0);
  const apiMap = fs.readFileSync(path.join(P, 'repo-map-api.json'), 'utf8');

  const add = b2a('onboard', 'add', 'shop', 'web');
  assert.deepEqual([add.json.added, add.json.refresh], [['web'], ['api', 'web']]);
  assert.equal(add.json.repoStatus.api.status, 'read', 'api was read: not reset');
  assert.equal(add.json.repoStatus.web.status, 'pending');
  assert.ok(stateOf(root).snapshots.api, 'its snapshot is kept');
  assert.deepEqual(Object.keys(b2a('onboard', 'snapshot', 'shop').json.snapshots), ['web'], 'only the repo that still needs a read is snapshotted');
  assert.deepEqual(Object.keys(b2a('onboard', 'facts', 'shop').json.facts), ['web']);
  assert.equal(fs.readFileSync(path.join(P, 'repo-map-api.json'), 'utf8'), apiMap);

  driveRound(ws, ['web'], { smoke: ['web'], gate: false });
  const refused = b2a('onboard', 'gate', 'shop');
  assert.equal(refused.code, 1);
  assert.match(refused.stdout + refused.stderr, /no smoke result for api/);
  assert.equal(b2a('onboard', 'smoke', 'shop', 'api', '--status', 'passed').code, 0);
  assert.equal(b2a('onboard', 'gate', 'shop').code, 0);
  assert.equal(b2a('onboard', 'approve', 'shop').code, 0);
  assert.deepEqual(Object.values(b2a('onboard', 'status', 'shop').json.repoStatus).map((x) => x.status), ['done', 'done']);
});

test('approve with changes for read-repos puts the round repos back to pending, so the next snapshot and facts read them again', () => {
  const state = { project: 'shop', repos: ['api', 'web'], refresh: ['web'], steps: {}, repoStatus: { api: { status: 'done' }, web: { status: 'agents' } } };
  pp.resetSteps(state, ['system-map']);
  assert.equal(state.repoStatus.web.status, 'agents', 'other steps leave the progress alone');
  pp.resetSteps(state, ['read-repos']);
  assert.deepEqual([state.repoStatus.api.status, state.repoStatus.web.status], ['done', 'pending']);
  assert.equal(pp.needsRead(state, 'web'), true);
  assert.equal(pp.needsRead(state, 'api'), false, 'api is not in the round');
});

test('the org config proposal G0 showed is the one that is applied: a changed proposal refuses the approval until the gate is run again', (t) => {
  const ws = workspaceOf(t);
  const { root, b2a, orgFile } = ws;
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--repos', 'api').code, 0);
  driveRound(ws, ['api'], { first: true, approve: false });
  const orgBefore = fs.readFileSync(orgFile, 'utf8');
  const proposal = path.join(root, '.brief2app', 'onboarding', 'shop', 'org-config.proposal.yaml');
  fs.writeFileSync(proposal, fs.readFileSync(proposal, 'utf8').replace('repos: [api]', 'repos: [api, ghost]'));
  const refused = b2a('onboard', 'approve', 'shop');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /org config proposal changed since "onboard gate"/);
  assert.equal(fs.readFileSync(orgFile, 'utf8'), orgBefore, 'nothing was written to the org config');
  assert.notEqual(stateOf(root).status, 'approved');
  assert.equal(b2a('onboard', 'status', 'shop').json.repoStatus.api.status, 'agents');
  const record = path.join(root, '.brief2app', 'onboarding', 'shop', 'org-proposal.json');
  // The record counts too: another target file or another digest of the file it was made against.
  assert.equal(b2a('onboard', 'gate', 'shop').code, 0, 'the gate prepares the proposal again');
  const rec = jsonOf(record);
  fs.writeFileSync(record, JSON.stringify({ ...rec, beforeSha256: '0'.repeat(64) }));
  assert.match(b2a('onboard', 'approve', 'shop').stderr, /org config proposal changed/);
  assert.equal(b2a('onboard', 'gate', 'shop').code, 0);
  const ok = b2a('onboard', 'approve', 'shop');
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.json.orgConfig.status, 'updated');
  assert.match(fs.readFileSync(orgFile, 'utf8'), /repos: \[api\]/);
  assert.doesNotMatch(fs.readFileSync(orgFile, 'utf8'), /ghost/);
});

test('a project whose values another project reads through a YAML alias is not edited in place: a manual proposal, the org file untouched', (t) => {
  const org = `schemaVersion: 1\n${ENGINES_OFF}projects:\n  shop:\n    repos: &repos [api]\n  other:\n    repos: *repos\n`;
  const ws = workspaceOf(t, { org });
  const { root, b2a, orgFile } = ws;
  assert.equal(b2a('onboard', 'init', '--project', 'shop', '--repos', 'api,web').code, 0);
  const gate = driveRound(ws, ['api', 'web'], { first: true, approve: false });
  assert.equal(gate.orgConfig.kind, 'local');
  assert.match(gate.orgConfig.instructions, /not edited: projects\.shop defines the YAML anchor &repos, which other projects may read through an alias/);
  assert.match(gate.orgConfig.diff, /\+ {4}repos:\n?|\+ {6}- api/);
  const ok = b2a('onboard', 'approve', 'shop');
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.json.orgConfig.status, 'proposal');
  assert.equal(fs.readFileSync(orgFile, 'utf8'), org, 'the org file is not touched');
  assert.ok(fs.existsSync(path.join(root, '.brief2app', 'onboarding', 'shop', 'org-config.proposal.yaml')));
});
