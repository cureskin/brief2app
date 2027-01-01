// Versioned setup migrations (ADR-036): the layout version in .brief2app/setup.json, ordered migrations/NNN-<name>.mjs with
// check, plan and apply, a backup with a manifest before each one, a restore when one fails, no migration while an agent
// runs, rollback, and the gate that holds new tasks. Migration 001 itself moves an old one-folder layout to both CLIs' folders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, tmpProject, write, cli, hook } from './helpers.mjs';
import { onboarded } from './onboard-helpers.mjs';
import * as prov from '../lib/core/profiles/agent-provenance.mjs';
import * as pp from '../lib/core/project/project-profile.mjs';
import * as setup from '../lib/core/setup/setup-migrate.mjs';
import { startAgent, stopAgent, registryFile } from '../lib/core/delivery/agents-registry.mjs';
import { sha256 } from '../lib/util/fsutil.mjs';
import { runtime } from '../lib/runtime/index.mjs';
import { exportProfile, INSTALL_MARKER } from '../lib/runtime/opencode-profile.mjs';
import * as st from '../lib/core/run/state.mjs';
import * as lane from '../lib/core/profiles/agent-lane.mjs';
import { pluginVersion } from '../lib/core/setup/deps.mjs';

const CLAUDE = { B2A_RUNTIME: 'claude-code' };
const OPENCODE = { B2A_RUNTIME: 'opencode' };
const read = (f) => fs.readFileSync(f, 'utf8');
const NOW = Date.parse('2026-12-31T10:00:00Z');
const gen = (name, extra = {}) => ({ id: 2, name, description: 'test', check: () => ({ needed: true, reasons: ['r'] }), plan: () => ({ steps: [] }), apply: () => {}, ...extra });

/** A project as an older plugin left it: `<repo>-developer` profiles in the Claude Code folder only, a .brief2app folder. */
function oldLayout(t) {
  const { root, dir } = onboarded(t);
  const r = pp.writeDevelopers({ root, profileDir: dir, project: 'shop', repos: ['api', 'web'], config: null, rt: runtime(CLAUDE) });
  assert.deepEqual(r.errors, []);
  for (const f of r.written.filter((x) => x.includes(`${path.sep}.opencode${path.sep}`))) fs.rmSync(f);
  fs.rmSync(path.join(root, '.opencode'), { recursive: true, force: true });
  return { root, dir, cc: (n) => path.join(root, '.claude', 'agents', `${n}.md`), oc: (n) => path.join(root, '.opencode', 'agents', `${n}.md`) };
}

/** What `brief2app opencode install` of an older plugin wrote: a copy of the Claude Code profile with the install marker and a manifest entry. */
function installCopy(root, profileFile, name) {
  const text = exportProfile(prov.strip(read(profileFile)), { comments: [INSTALL_MARKER], meta: false });
  const file = path.join(root, '.opencode', 'agents', `${name}.md`);
  write(file, text);
  write(path.join(root, '.opencode', 'brief2app-install.json'), `${JSON.stringify({ version: 1, files: { [`agents/${name}.md`]: sha256(text) }, provenance: { [`agents/${name}.md`]: { kind: 'agent', plugin: '0.30.0' } } }, null, 2)}\n`);
  return { file, text };
}

test('the shipped migrations are named NNN-<name>.mjs with matching ids and a check, plan and apply', async () => {
  const all = await setup.loadMigrations();
  assert.deepEqual(all.map((m) => [m.id, m.name]), [[1, 'shared-agent-layout'], [2, 'adopt-legacy-profiles'], [3, 'opencode-package-plugin']]);
  const dir = tmpProject({ after() {} });
  write(path.join(dir, 'bad-name.mjs'), 'export default {};');
  await assert.rejects(setup.loadMigrations(dir), /named NNN-<name>\.mjs/);
  write(path.join(dir, '002-x.mjs'), 'export default { id: 3, name: "x", check() {}, plan() {}, apply() {} };');
  fs.rmSync(path.join(dir, 'bad-name.mjs'));
  await assert.rejects(setup.loadMigrations(dir), /must export default \{ id: 2, name: "x"/);
  assert.deepEqual(await setup.loadMigrations(path.join(dir, 'none')), []);
  fs.rmSync(dir, { recursive: true });
});

test('a fresh project: nothing to migrate, no .brief2app folder from a session start, the version recorded by an explicit run', async (t) => {
  const root = tmpProject(t);
  const auto = await setup.migrate({ root, auto: true, now: NOW });
  assert.deepEqual([auto.status, auto.skipped.map((s) => s.name), fs.existsSync(path.join(root, '.brief2app'))], ['up-to-date', ['shared-agent-layout', 'adopt-legacy-profiles', 'opencode-package-plugin'], false]);
  assert.equal(await setup.blocker({ root }), null);
  assert.deepEqual(await setup.warningLines({ root, now: NOW }), []);
  const explicit = await setup.migrate({ root, now: NOW });
  assert.equal(explicit.to, 3);
  assert.deepEqual([setup.readSetup(root).version, fs.existsSync(setup.backupsDir(root))], [3, false], 'no backup when nothing was touched');
  assert.equal((await setup.migrate({ root, now: NOW })).status, 'up-to-date');
});

test('migration 001: every generated profile is written for the other CLI too, with a backup and the version recorded; a second run is a no-op', async (t) => {
  const { root, cc, oc } = oldLayout(t);
  const before = await setup.status({ root });
  assert.deepEqual([before.version, before.latest, before.pending.map((p) => p.name)], [0, 3, ['shared-agent-layout']]);
  assert.match((await setup.warningLines({ root, now: NOW }))[0], /^WARN setup: 1 migration pending \(shared-agent-layout\): run "brief2app setup migrate"/);
  const r = await setup.migrate({ root, now: NOW });
  assert.deepEqual([r.status, r.from, r.to, r.migrated.map((m) => [m.id, m.name, m.steps])], ['migrated', 0, 3, [[1, 'shared-agent-layout', 2]]]);
  for (const n of ['api-developer', 'web-developer']) {
    const copy = prov.read(read(oc(n)));
    const source = prov.read(read(cc(n)));
    assert.deepEqual([copy.kind, copy.ref, copy.sources], [source.kind, source.ref, source.sources], 'both copies carry the same provenance');
    assert.equal(prov.contentHash(read(oc(n))), copy.content);
  }
  const manifest = JSON.parse(read(path.join(setup.backupsDir(root), r.backup, 'manifest.json')));
  assert.deepEqual([manifest.from, manifest.to, manifest.migrations[0].files.map((f) => [f.file, f.existed])], [0, 1, [['.opencode/agents/api-developer.md', false], ['.opencode/agents/web-developer.md', false]]]);
  assert.match(read(path.join(root, '.gitignore')), /^\.brief2app\/backups\/$/m);
  assert.deepEqual([setup.readSetup(root).version, setup.readSetup(root).last.to], [3, 3]);
  assert.match(setup.summary(r)[0], /^setup: migrated from v0 to v3 \(shared-agent-layout\); backup \.brief2app\/backups\/.*"brief2app setup rollback /);
  assert.match((await setup.warningLines({ root, now: NOW + 1000 }))[0], /^setup: migrated from v0 to v3 \(shared-agent-layout\) at 2026-12-31T10:00:00.000Z$/);
  assert.deepEqual(await setup.warningLines({ root, now: NOW + 25 * 3600 * 1000 }), [], 'the digest shows it for a day');
  const again = await setup.migrate({ root, now: NOW });
  assert.deepEqual([again.status, fs.readdirSync(setup.backupsDir(root)).length], ['up-to-date', 1]);
});

test('migration 001 takes over the opencode install\'s copy of a generated profile when nobody edited it, and rewrites the manifest', async (t) => {
  const { root, cc, oc } = oldLayout(t);
  const { text } = installCopy(root, cc('api-developer'), 'api-developer');
  const r = await setup.migrate({ root, now: NOW });
  assert.equal(r.status, 'migrated');
  assert.notEqual(read(oc('api-developer')), text);
  assert.ok(prov.read(read(oc('api-developer'))), 'it is now a generated profile with provenance');
  const manifest = JSON.parse(read(path.join(root, '.opencode', 'brief2app-install.json')));
  assert.deepEqual(Object.keys(manifest.files), [], 'the install no longer owns it');
  assert.deepEqual(r.warnings, []);
});

test('a hand-edited install copy is never overwritten: the new version goes beside it as .new, with a warning that the digest shows', async (t) => {
  const { root, cc, oc } = oldLayout(t);
  const { text } = installCopy(root, cc('api-developer'), 'api-developer');
  const mine = `${text}\nMy own rule.\n`;
  fs.writeFileSync(oc('api-developer'), mine);
  const r = await setup.migrate({ root, now: NOW });
  assert.equal(r.status, 'migrated');
  assert.equal(read(oc('api-developer')), mine);
  assert.ok(prov.read(read(`${oc('api-developer')}.new`)));
  assert.match(r.warnings[0], /api-developer\.md was edited by hand, so it stays: the new version is .*api-developer\.md\.new, merge it by hand/);
  assert.ok(fs.existsSync(oc('web-developer')), 'the other profile is migrated');
  assert.match((await setup.warningLines({ root, now: NOW })).join('\n'), /WARN setup: .*edited by hand/);
});

test('a failed migration restores its backup, stops, records why and blocks new tasks until `setup migrate` succeeds', async (t) => {
  const root = tmpProject(t);
  const agents = path.join(root, '.claude', 'agents');
  const keep = write(path.join(agents, 'keep.md'), 'original\n');
  const fresh = path.join(agents, 'fresh.md');
  let calls = 0;
  const flaky = gen('flaky', {
    plan: () => ({ steps: [{ op: 'write', file: keep, text: 'changed\n', guard: sha256('original\n') }, { op: 'write', file: fresh, text: 'new\n', guard: null }] }),
    apply: (ctx, plan) => { calls += 1; ctx.applySteps(plan.steps); if (calls === 1) throw new Error('disk on fire'); },
  });
  const failed = await setup.migrate({ root, now: NOW, migrations: [gen('first', { id: 1, check: () => ({ needed: false }) }), flaky] });
  assert.deepEqual([failed.status, failed.migration, failed.error, failed.to], ['failed', 2, 'disk on fire', 1]);
  assert.deepEqual([read(keep), fs.existsSync(fresh)], ['original\n', false], 'restored');
  const record = setup.readSetup(root);
  assert.deepEqual([record.version, record.failure.migration, record.failure.error], [1, 2, 'disk on fire']);
  const migrations = [gen('first', { id: 1, check: () => ({ needed: false }) }), flaky];
  assert.match(await setup.blocker({ root, migrations }), /^setup migration 002 \(flaky\) failed: disk on fire; its files were restored from \.brief2app\/backups\/.*new tasks start after it succeeds/);
  assert.match(setup.summary(failed)[0], /^WARN setup: migration 2 failed: disk on fire.*New tasks are blocked/);
  assert.match((await setup.warningLines({ root, migrations, now: NOW }))[0], /WARN setup: migration 2 failed \(disk on fire\)/);
  assert.equal((await setup.migrate({ root, auto: true, migrations })).status, 'failed', 'a session start does not retry on its own');
  const ok = await setup.migrate({ root, now: NOW + 1, migrations });
  assert.deepEqual([ok.status, read(keep), read(fresh), setup.readSetup(root).failure], ['migrated', 'changed\n', 'new\n', undefined]);
  assert.equal(await setup.blocker({ root, migrations }), null);
});

test('a migration may touch only brief2app\'s generated setup files, never run state, approvals, the ledger, secrets or app code', async (t) => {
  const root = tmpProject(t);
  for (const bad of [path.join(root, '.brief2app', 'runs', 'r1', 'approvals.jsonl'), path.join(root, '.brief2app', 'runs', 'r1', 'ledger.jsonl'), path.join(root, '.env'), path.join(root, 'src', 'app.ts'), path.join(root, '.claude', 'settings.json'), path.join(root, '.brief2app', 'active-run')]) {
    write(bad, 'keep\n');
    const m = gen('bad', { plan: () => ({ steps: [{ op: 'write', file: bad, text: 'x', guard: sha256('keep\n') }] }) });
    const r = await setup.migrate({ root, now: NOW, migrations: [m] });
    assert.deepEqual([r.status, read(bad)], ['failed', 'keep\n'], bad);
    assert.match(r.error, /may only touch brief2app's generated setup files/);
    fs.rmSync(setup.setupFile(root));
  }
  for (const [plan, why] of [[{ steps: 'x' }, /must return/], [{ steps: [{ op: 'chmod', file: path.join(root, '.claude', 'agents', 'a.md'), guard: null }] }, /unknown step/], [{ steps: [{ op: 'write', file: path.join(root, '.claude', 'agents', 'a.md'), guard: null }] }, /has no text/], [{ steps: [{ op: 'remove', file: path.join(root, '.claude', 'agents', 'a.md') }] }, /no guard/]]) {
    const r = await setup.migrate({ root, now: NOW, migrations: [gen('shape', { plan: () => plan })] });
    assert.match(r.error, why);
    fs.rmSync(setup.setupFile(root));
  }
});

test('applySteps never replaces or removes what is not what brief2app wrote: a removed file with other content stays, a written one gets a .new', async (t) => {
  const root = tmpProject(t);
  const mine = write(path.join(root, '.claude', 'commands', 'mine.md'), 'mine\n');
  const gone = write(path.join(root, '.claude', 'commands', 'gone.md'), 'generated\n');
  const same = write(path.join(root, '.claude', 'commands', 'same.md'), 'x\n');
  const m = gen('steps', {
    plan: () => ({ steps: [
      { op: 'write', file: mine, text: 'new\n', guard: sha256('older\n') }, { op: 'remove', file: gone, guard: sha256('generated\n') },
      { op: 'remove', file: mine, guard: sha256('generated\n') }, { op: 'write', file: same, text: 'x\n', guard: null },
    ] }),
    apply: (ctx, plan) => ctx.applySteps(plan.steps),
  });
  const r = await setup.migrate({ root, now: NOW, migrations: [m] });
  assert.deepEqual([read(mine), read(`${mine}.new`), fs.existsSync(gone), r.migrated[0].steps], ['mine\n', 'new\n', false, 1]);
  assert.equal(r.warnings.length, 2);
});

test('migrations are deferred while any run has an agent running, then run when it returns; init-run and `agents start` wait for them', async (t) => {
  const { root } = oldLayout(t);
  const run = st.createRun(root, {});
  const file = registryFile(run.dir);
  await startAgent(file, { agentId: 'a1', taskId: 'T1', role: 'api-developer' });
  assert.deepEqual(setup.runningAgents(root).map((a) => [a.run, a.role]), [[run.runId, 'api-developer']]);
  const deferred = await setup.migrate({ root, auto: true, now: NOW });
  assert.deepEqual([deferred.status, deferred.pending, deferred.running[0].role], ['deferred', ['shared-agent-layout'], 'api-developer']);
  assert.match(setup.summary(deferred)[0], /^WARN setup: migration shared-agent-layout deferred: agents are running \(api-developer in run /);
  assert.match(await setup.blocker({ root }), /pending \(shared-agent-layout\) and agents are still running \(api-developer\): new tasks wait until they return/);
  assert.match((await setup.warningLines({ root, now: NOW }))[0], /1 migration pending .*: deferred, 1 agent is running/);
  assert.equal(fs.existsSync(path.join(root, '.opencode', 'agents', 'api-developer.md')), false, 'running agents keep the layout they started on');
  const blocked = cli(root, ['agents', 'start', run.runId, 'T2', '--agent-id', 'a2', '--role', 'web-developer'], CLAUDE);
  assert.notEqual(blocked.code, 0);
  assert.match(blocked.stderr, /no new agent: setup migration pending/);
  await stopAgent(file, 'a1');
  const started = cli(root, ['agents', 'start', run.runId, 'T2', '--agent-id', 'a2', '--role', 'web-developer'], CLAUDE);
  assert.equal(started.code, 0, started.stderr);
  assert.equal(setup.readSetup(root).version, 3, 'the gate migrated before the agent started');
  assert.ok(fs.existsSync(path.join(root, '.opencode', 'agents', 'api-developer.md')));
});

test('setup.autoMigrate: false warns and blocks new tasks until `setup migrate` runs', async (t) => {
  const { root } = oldLayout(t);
  const config = { setup: { autoMigrate: false } };
  const r = await setup.migrate({ root, auto: true, config });
  assert.equal(r.status, 'manual');
  assert.equal(fs.existsSync(path.join(root, '.opencode')), false);
  assert.match(setup.summary(r)[0], /^WARN setup: a setup migration is pending and setup.autoMigrate is off.*New tasks are blocked/);
  assert.match(await setup.blocker({ root, config }), /setup.autoMigrate is off/);
  assert.match((await setup.warningLines({ root, config }))[0], /\(setup\.autoMigrate is off\)/);
  const { sessionStart } = await import('../lib/core/setup/session-start.mjs');
  const s = await sessionStart({ root, env: {}, config });
  assert.match(s.blocked, /setup migration pending/);
  assert.match(s.warnings.join('\n'), /new tasks are blocked/);
  const org = write(path.join(root, 'org.yaml'), 'schemaVersion: 1\nsetup: { autoMigrate: false }\n');
  const brief = path.join(ROOT, 'test', 'fixtures', 'brief.md');
  const init = cli(root, ['init-run', '--brief', brief, '--org-config', org], CLAUDE);
  assert.notEqual(init.code, 0);
  assert.match(init.stderr, /no new run: setup migration pending/);
  const migrated = cli(root, ['setup', 'migrate'], CLAUDE);
  assert.equal(migrated.code, 0, migrated.stderr);
  assert.equal(migrated.json.status, 'migrated');
  assert.equal(await setup.blocker({ root, config }), null);
  const ok = cli(root, ['init-run', '--brief', brief, '--org-config', org], CLAUDE);
  assert.equal(ok.code, 0, ok.stderr);
});

test('rollback restores the backed-up files, removes what the migration created, and pauses automatic migration until `setup migrate`', async (t) => {
  const { root, oc } = oldLayout(t);
  const r = await setup.migrate({ root, now: NOW });
  assert.equal(fs.existsSync(oc('api-developer')), true);
  assert.deepEqual(setup.backups(root).map((b) => [b.ts, b.from, b.to, b.migrations]), [[r.backup, 0, 1, ['shared-agent-layout']]]);
  const back = setup.rollback({ root, ts: r.backup, now: NOW + 5 });
  assert.deepEqual([back.from, back.to, back.warnings, fs.existsSync(oc('api-developer')), fs.existsSync(oc('web-developer'))], [3, 0, [], false, false]);
  assert.deepEqual([setup.readSetup(root).version, !!setup.readSetup(root).hold], [0, true]);
  const held = await setup.migrate({ root, auto: true });
  assert.equal(held.status, 'held');
  assert.match(setup.summary(held)[0], /paused after a rollback/);
  assert.equal(await setup.blocker({ root }), null, 'a rollback is a person\'s decision: nothing blocks');
  assert.match((await setup.warningLines({ root }))[0], /paused after a rollback/);
  assert.equal((await setup.migrate({ root, now: NOW + 9 })).status, 'migrated');
  assert.equal(setup.readSetup(root).hold, undefined);
  assert.throws(() => setup.rollback({ root, ts: 'nope' }), /no backup nope/);
  assert.throws(() => setup.rollback({ root, ts: '../x' }), /needs a backup name/);
});

test('rollback keeps a file edited after the migration and puts the backed-up version beside it', async (t) => {
  const root = tmpProject(t);
  const file = write(path.join(root, '.claude', 'agents', 'a.md'), 'v1\n');
  const m = gen('edit', { plan: () => ({ steps: [{ op: 'write', file, text: 'v2\n', guard: sha256('v1\n') }] }), apply: (ctx, plan) => ctx.applySteps(plan.steps) });
  const r = await setup.migrate({ root, now: NOW, migrations: [m] });
  fs.writeFileSync(file, 'v2 and mine\n');
  const back = setup.rollback({ root, ts: r.backup });
  assert.match(back.warnings[0], /a\.md was edited after the migration, so it stays: the backed-up version is .*a\.md\.new/);
  assert.deepEqual([read(file), read(`${file}.new`)], ['v2 and mine\n', 'v1\n']);
});

test('both runtimes run the migrations at session start: the Claude Code hook and the opencode plugin setup', async (t) => {
  const a = oldLayout(t);
  const r = hook('install-deps', { cwd: a.root }, { CLAUDE_PROJECT_DIR: a.root });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.json.systemMessage, /setup: migrated from v0 to v3 \(shared-agent-layout\)/);
  assert.ok(fs.existsSync(a.oc('api-developer')));
  assert.equal(hook('install-deps', { cwd: a.root }, { CLAUDE_PROJECT_DIR: a.root }).stdout, '', 'nothing to say the second time');

  const b = oldLayout(t);
  const lines = await (await import('../lib/runtime/opencode-plugin.mjs')).syncGeneratedAgents(b.root);
  assert.match(lines.join('\n'), /setup: migrated from v0 to v3/);
  assert.ok(fs.existsSync(b.oc('web-developer')));
  assert.deepEqual(await (await import('../lib/runtime/opencode-plugin.mjs')).syncGeneratedAgents(b.root), []);
});

test('a failed migration at session start does not stop the later steps from being skipped or the session from starting', async (t) => {
  const root = tmpProject(t);
  const { sessionStart } = await import('../lib/core/setup/session-start.mjs');
  write(path.join(root, '.brief2app', 'setup.json'), JSON.stringify({ version: 0, failure: { migration: 1, name: 'shared-agent-layout', error: 'boom', at: 'x' } }));
  write(path.join(root, '.opencode', 'agents', 'reviewer.md'), '---\ndescription: d\nmode: subagent\n---\nB\n');
  const s = await sessionStart({ root, env: {}, config: null });
  assert.match(s.blocked, /migration 001 \(shared-agent-layout\) failed: boom/);
  assert.equal(fs.existsSync(path.join(root, '.claude', 'agents', 'reviewer.md')), false, 'the mirror waits for the layout');
  const bad = await sessionStart({ root: null, env: {} });
  assert.match(bad.warnings[0], /could not check the setup version/);
});

test('CLI: setup status lists the version, the pending migrations and the backups; migrate --dry-run plans; usage errors', async (t) => {
  const { root } = oldLayout(t);
  const status = cli(root, ['setup', 'status'], OPENCODE);
  assert.equal(status.code, 0, status.stderr);
  assert.deepEqual([status.json.version, status.json.latest, status.json.pending.map((p) => p.name), status.json.autoMigrate, status.json.running], [0, 3, ['shared-agent-layout'], true, []]);
  const plan = cli(root, ['setup', 'migrate', '--dry-run'], OPENCODE);
  assert.deepEqual([plan.json.status, plan.json.plans[0].needed, plan.json.plans[0].steps.map((s) => s.file)], ['planned', true, ['.opencode/agents/api-developer.md', '.opencode/agents/web-developer.md']]);
  assert.equal(fs.existsSync(path.join(root, '.opencode')), false);
  const done = cli(root, ['setup', 'migrate'], OPENCODE);
  assert.equal(done.json.status, 'migrated');
  const ts = done.json.backup;
  assert.equal(cli(root, ['setup', 'status'], OPENCODE).json.backups[0].ts, ts);
  const rolled = cli(root, ['setup', 'rollback', ts], OPENCODE);
  assert.deepEqual([rolled.code, rolled.json.to], [0, 0]);
  for (const args of [['setup'], ['setup', 'nope'], ['setup', 'rollback'], ['setup', 'status', 'x'], ['setup', 'rollback', ts, '--dry-run']]) assert.equal(cli(root, args, OPENCODE).code, 64, args.join(' '));
});

// ---- migration 002: profiles with no plugin version are update-required, so they are regenerated and stamped

const REPO_SECTION = '## Your repo (api lane)\n\n- Repo: acme/shop (default branch `main`)\n- A human rule the orchestrator was given.\n\n  Indented detail, two trailing spaces  \n- Tabs\there.';

/** A project with lane developers written by a plugin older than provenance: `x-brief2app` frontmatter, no provenance line. */
function legacyLanes(t, roles = ['shop-developer', 'shop-ui-developer']) {
  const root = tmpProject(t);
  const files = Object.fromEntries(roles.map((role) => {
    const text = lane.render({ role, description: `${role} of shop.`, preamble: REPO_SECTION }).replace('You are a Developer', 'You were a Developer');
    return [role, { file: write(path.join(root, '.claude', 'agents', `${role}.md`), text), text }];
  }));
  return { root, files, oc: (r) => path.join(root, '.opencode', 'agents', `${r}.md`) };
}
const repoOf = (text) => text.slice(text.indexOf('## Your repo'), text.indexOf(lane.LANE_HEADING));

test('migration 002 adopts profiles that recorded no plugin version: the plugin part regenerated, the repo section byte for byte, the version stamped, both CLIs written', async (t) => {
  const { root, files, oc } = legacyLanes(t);
  const dry = await setup.migrate({ root, dryRun: true });
  assert.deepEqual(dry.plans.map((p) => [p.name, p.needed]), [['shared-agent-layout', false], ['adopt-legacy-profiles', true], ['opencode-package-plugin', false]]);
  assert.equal(read(files['shop-developer'].file), files['shop-developer'].text, 'a dry run writes nothing');
  const r = await setup.migrate({ root, now: NOW });
  assert.deepEqual([r.status, r.to, r.migrated.map((m) => [m.name, m.detail])], ['migrated', 3, [['adopt-legacy-profiles', `adopted 2 legacy profiles (plugin v${pluginVersion()})`]]]);
  assert.ok(setup.summary(r).includes(`setup: adopted 2 legacy profiles (plugin v${pluginVersion()})`));
  for (const [role, { file, text }] of Object.entries(files)) {
    for (const f of [file, oc(role)]) {
      const now = read(f);
      const record = prov.read(now);
      assert.deepEqual([record.kind, record.role, record.plugin], ['lane-developer', role, pluginVersion()], f);
      assert.doesNotMatch(now, /You were a Developer/);
      assert.equal(repoOf(now), repoOf(text), 'the repo section is kept byte for byte');
    }
    assert.equal(read(path.join(setup.backupsDir(root), r.backup, 'files', '.claude', 'agents', `${role}.md`)), text, 'the original is in the backup');
  }
  assert.match((await setup.warningLines({ root, now: NOW + 1000 })).join('\n'), /setup: adopted 2 legacy profiles \(plugin v/);
  const status = cli(root, ['agents', 'status'], CLAUDE);
  assert.deepEqual([status.json.counts['update-required'], status.json.counts['up-to-date']], [0, 4]);
  const again = await setup.migrate({ root, now: NOW + 5 });
  assert.deepEqual([again.status, fs.readdirSync(setup.backupsDir(root)).length], ['up-to-date', 1], 'a second run does nothing');
});

test('before the migration `agents status` reports a profile with no plugin version as update-required, and the session start runs the migration', async (t) => {
  const { root, files } = legacyLanes(t, ['shop-developer']);
  const status = cli(root, ['agents', 'status'], CLAUDE);
  assert.deepEqual(status.json.entries.map((e) => [e.role, e.status, e.plugin]), [['shop-developer', 'update-required', null]]);
  assert.match(status.json.warnings[0], /no plugin version, so an update is required \(shop-developer\)/);
  const r = hook('install-deps', { cwd: root }, { CLAUDE_PROJECT_DIR: root });
  assert.match(r.json.systemMessage, /setup: adopted 1 legacy profile \(plugin v/);
  assert.ok(prov.read(read(files['shop-developer'].file)));
});

test('a profile whose plugin part cannot be located is not rewritten: the current version goes beside it as .new with a warning', async (t) => {
  const { root, files, oc } = legacyLanes(t);
  const ambiguous = `${files['shop-developer'].text}\n## Team conventions\n\nWritten by hand.\n`;
  fs.writeFileSync(files['shop-developer'].file, ambiguous);
  const r = await setup.migrate({ root, now: NOW });
  assert.equal(r.status, 'migrated');
  assert.equal(read(files['shop-developer'].file), ambiguous);
  assert.ok(prov.read(read(`${files['shop-developer'].file}.new`)));
  assert.match(r.warnings[0], /shop-developer\.md recorded no plugin version but its plugin part cannot be located \("## Team conventions" after the heading is not a section/);
  assert.match(r.warnings[0], /the current version is \.claude\/agents\/shop-developer\.md\.new, merge it by hand/);
  assert.equal(fs.existsSync(oc('shop-developer')), false, 'no copy for the other CLI of what is not adopted');
  assert.ok(prov.read(read(files['shop-ui-developer'].file)), 'the other profile is adopted');
  assert.deepEqual(r.migrated[0].detail, `adopted 1 legacy profile (plugin v${pluginVersion()})`);
  assert.match((await setup.warningLines({ root, now: NOW })).join('\n'), /WARN setup: .*shop-developer\.md recorded no plugin version/);
});

test('rolling back migration 002 restores the originals and removes what it created; automatic adoption stays paused until `setup migrate`', async (t) => {
  const { root, files, oc } = legacyLanes(t, ['shop-developer']);
  const r = await setup.migrate({ root, now: NOW });
  assert.ok(prov.read(read(files['shop-developer'].file)));
  const back = setup.rollback({ root, ts: r.backup, now: NOW + 5 });
  assert.deepEqual([back.warnings, read(files['shop-developer'].file), fs.existsSync(oc('shop-developer'))], [[], files['shop-developer'].text, false]);
  const { sessionStart } = await import('../lib/core/setup/session-start.mjs');
  const held = await sessionStart({ root, env: {} });
  assert.equal(read(files['shop-developer'].file), files['shop-developer'].text, 'the session start does not adopt it again');
  assert.match(held.warnings.join('\n'), /1 with no plugin version need an update \(shop-developer\.md\)|paused after a rollback/);
  assert.equal((await setup.migrate({ root, now: NOW + 9 })).status, 'migrated');
  assert.ok(prov.read(read(files['shop-developer'].file)));
});

test('agents refresh adopts a profile that shows up later, saves the original, and `setup rollback` of that backup restores it', (t) => {
  const { root, files } = legacyLanes(t, ['shop-developer']);
  write(setup.setupFile(root), JSON.stringify({ version: 2, history: [] }));
  const r = cli(root, ['agents', 'refresh'], CLAUDE);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([r.json.adopted.map((x) => x.role), r.json.newFiles], [['shop-developer', 'shop-developer'], []]);
  assert.ok(prov.read(read(files['shop-developer'].file)));
  assert.match(r.json.backup, /^adopt-/);
  const back = cli(root, ['setup', 'rollback', r.json.backup], CLAUDE);
  assert.equal(back.code, 0, back.stderr);
  assert.equal(read(files['shop-developer'].file), files['shop-developer'].text);
  assert.deepEqual(back.json.warnings, []);
});

test('migration 002 waits for a running agent like every migration, and leaves a hand-written profile without x-brief2app alone', async (t) => {
  const { root, files } = legacyLanes(t, ['shop-developer']);
  const mine = write(path.join(root, '.claude', 'agents', 'my-developer.md'), '---\nname: my-developer\ndescription: mine\n---\nDeveloper profile (brief2app) is a phrase I like.\n');
  const run = st.createRun(root, {});
  await startAgent(registryFile(run.dir), { agentId: 'a1', taskId: 'T1', role: 'shop-developer' });
  const deferred = await setup.migrate({ root, auto: true, now: NOW });
  assert.deepEqual([deferred.status, deferred.pending], ['deferred', ['adopt-legacy-profiles']]);
  assert.equal(read(files['shop-developer'].file), files['shop-developer'].text);
  await stopAgent(registryFile(run.dir), 'a1');
  assert.equal((await setup.migrate({ root, auto: true, now: NOW })).status, 'migrated');
  assert.match(read(mine), /a phrase I like/);
  assert.equal(prov.read(read(mine)), null);
});

test('adoption keeps what ties the profile to its repo: the description and the goal that names the repo survive, the plugin\'s own header keys are regenerated', async (t) => {
  const { root, files } = legacyLanes(t, ['shop-developer']);
  const { file, text } = files['shop-developer'];
  const customized = text
    .replace('    - Implement the task\'s acceptance criteria with tests\n', '    - Implement the task\'s acceptance criteria with tests in acme/shop only\n')
    .replace(/^ {4}- The affected checks.*$/m, '    - Tests and lint pass locally before returning done');
  assert.notEqual(customized, text);
  fs.writeFileSync(file, customized);
  const r = await setup.migrate({ root, now: NOW });
  assert.deepEqual(r.warnings, [], 'the repo is named in the "Your repo" section, so the goal is derived without a warning');
  const now = read(file);
  const fm = (await import('../lib/util/frontmatter.mjs')).parseFrontmatter(now).frontmatter;
  assert.equal(fm.description, 'shop-developer of shop.');
  assert.deepEqual(fm['x-brief2app'].goals, ['Implement the task\'s acceptance criteria with tests in acme/shop only', 'Touch only files matching the task\'s filesOwned', fm['x-brief2app'].goals[2]]);
  assert.match(fm['x-brief2app'].goals[2], /^The affected checks \(lint, type-check, related tests\)/, 'the plugin\'s other goals are the current ones');
  assert.equal(fm['x-brief2app'].modelTier, 'build', 'plugin-owned keys come from the plugin');
  assert.equal(fm['x-brief2app'].goals.length, 3);
  const next = await setup.migrate({ root, now: NOW + 9 });
  assert.equal(next.status, 'up-to-date');
  const refreshed = cli(root, ['agents', 'refresh'], CLAUDE);
  assert.deepEqual([refreshed.json.refreshed, refreshed.json.adopted], [[], []]);
  const again = lane.render({ role: 'shop-developer', description: fm.description, preamble: lane.preambleOf(now), goals: lane.repoGoalsOf(now, lane.preambleOf(now)).kept });
  assert.equal(lane.repoGoalsOf(again, lane.preambleOf(now)).kept.length, 1, 'a later render keeps it too, so a refresh does not lose it');
});

test('a goal that names a repo the "Your repo" section does not mention is kept and warned about', async (t) => {
  const { root, files } = legacyLanes(t, ['shop-developer']);
  const { file, text } = files['shop-developer'];
  fs.writeFileSync(file, text.replace('    - Touch only files matching', '    - Implement it in other/place only\n    - Touch only files matching'));
  const r = await setup.migrate({ root, now: NOW });
  assert.match(r.warnings[0], /shop-developer\.md: the goal "Implement it in other\/place only" names a repo that the "Your repo" section does not mention: kept as it was/);
  assert.match(read(file), /Implement it in other\/place only/);
  assert.ok(prov.read(read(file)));
});

// ---- recheck: a migration for a layout that can come back is checked at every start, never recorded as done while unneeded

test('a recheck migration is skipped while it is not needed without being recorded as done, runs when it becomes needed, and never lowers the version', async (t) => {
  const root = tmpProject(t);
  const flag = path.join(root, 'flag');
  const seen = path.join(root, 'seen.txt');
  const migrations = [
    { id: 1, name: 'once', check: () => ({ needed: false }), plan: () => ({ steps: [] }), apply() {} },
    {
      id: 2, name: 'comes-back', recheck: true,
      check: () => ({ needed: fs.existsSync(flag), reasons: ['the flag is there'] }),
      plan: () => ({ steps: [{ op: 'write', file: path.join(root, '.opencode', 'agents', 'x.md'), text: 'x', guard: null, reason: 'x' }] }),
      apply(ctx, plan) { ctx.applySteps(plan.steps); fs.appendFileSync(seen, 'ran\n'); },
    },
  ];
  const first = await setup.migrate({ root, migrations, now: NOW });
  assert.deepEqual([first.status, first.to, first.skipped.map((s) => s.name)], ['up-to-date', 2, ['once', 'comes-back']]);
  assert.equal(setup.readSetup(root).version, 2);
  assert.deepEqual((await setup.status({ root, migrations })).pending, []);
  assert.equal((await setup.migrate({ root, migrations, now: NOW, auto: true })).status, 'up-to-date');
  fs.writeFileSync(flag, '');
  const status = await setup.status({ root, migrations });
  assert.deepEqual(status.pending.map((p) => [p.name, p.reasons]), [['comes-back', ['the flag is there']]]);
  assert.match(await setup.blocker({ root, migrations }), /setup migration pending \(comes-back\)/);
  const dry = await setup.migrate({ root, migrations, dryRun: true });
  assert.deepEqual(dry.plans.map((p) => [p.name, p.needed]), [['comes-back', true]]);
  const run = await setup.migrate({ root, migrations, now: NOW + 1, auto: true });
  assert.deepEqual([run.status, run.from, run.to, run.migrated.map((m) => m.name)], ['migrated', 2, 2, ['comes-back']]);
  assert.equal(fs.readFileSync(seen, 'utf8'), 'ran\n');
  assert.equal(setup.readSetup(root).version, 2, 'the recorded version never goes down');
  assert.ok(setup.backups(root).at(-1).migrations.includes('comes-back'));
  fs.rmSync(path.join(root, '.opencode'), { recursive: true });
  fs.rmSync(flag);
  assert.equal((await setup.migrate({ root, migrations, now: NOW + 2 })).status, 'up-to-date');
});

test('an explicit run with nothing left to migrate clears a failure that a recheck migration no longer needs; an automatic run and a dry run leave it', async (t) => {
  const root = tmpProject(t);
  const flag = path.join(root, 'flag');
  fs.writeFileSync(flag, '');
  const migrations = [{
    id: 1, name: 'rechecked', recheck: true,
    check: () => ({ needed: fs.existsSync(flag), reasons: ['the flag is there'] }),
    plan: () => ({ steps: [] }),
    apply() { throw new Error('rejected'); },
  }];
  assert.equal((await setup.migrate({ root, migrations, now: NOW })).status, 'failed');
  assert.equal(setup.readSetup(root).failure.migration, 1);
  assert.match(await setup.blocker({ root, migrations }), /failed: rejected/);
  fs.rmSync(flag);
  assert.equal((await setup.migrate({ root, migrations, now: NOW + 1, auto: true })).status, 'failed', 'a session start does not clear it');
  await setup.migrate({ root, migrations, now: NOW + 1, dryRun: true });
  assert.ok(setup.readSetup(root).failure, 'a dry run does not either');
  assert.equal((await setup.migrate({ root, migrations, now: NOW + 2 })).status, 'up-to-date');
  assert.equal(setup.readSetup(root).failure, undefined);
  assert.equal(await setup.blocker({ root, migrations }), null);
});
