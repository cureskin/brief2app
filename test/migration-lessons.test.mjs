// The migration developer profile and the lessons wiring around the developer-type profiles (ADR-035): the profile
// carries the developer rules in full, lane profiles are generated for it like `<repo>-developer`, refresh never
// touches or drops lessons (they live in .brief2app/lessons, not in a profile), the digest lists new lessons once, and
// the retro reads them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, cli, tmpProject, write } from './helpers.mjs';
import * as prov from '../lib/core/profiles/agent-provenance.mjs';
import * as lane from '../lib/core/profiles/agent-lane.mjs';
import * as sync from '../lib/core/profiles/agent-sync.mjs';
import * as lessons from '../lib/core/delivery/lessons.mjs';
import { MAX_AGENT_NAME } from '../lib/util/frontmatter.mjs';
import * as impact from '../lib/core/impact/impact.mjs';
import * as retroMetrics from '../lib/core/improve/retro-metrics.mjs';
import { checkProfile, discover } from '../lib/core/profiles/catalog.mjs';
import { validate } from '../lib/util/validate.mjs';
import { runtime } from '../lib/runtime/index.mjs';

const CLAUDE = { B2A_RUNTIME: 'claude-code' };
const OPENCODE = { B2A_RUNTIME: 'opencode' };
const read = (f) => fs.readFileSync(f, 'utf8');
const DEV = read(path.join(ROOT, 'agents', 'delivery', 'developer.md'));
const MIG = read(path.join(ROOT, 'agents', 'delivery', 'migration-developer.md'));
const PR = 'https://github.com/acme/shop/pull/12#discussion_r345';
const RULE = 'Update every barrel file when you move a folder.';
const after = (text, marker) => text.slice(text.indexOf(marker));

function run(t) {
  const root = tmpProject(t);
  const init = cli(root, ['init-run', '--brief', path.join(ROOT, 'test', 'fixtures', 'brief.md')], CLAUDE);
  assert.equal(init.code, 0, init.stderr);
  return { root, runId: init.json.runId };
}

test('migration-developer: a valid developer-tier profile with the migration method and the developer rules in full', () => {
  const r = checkProfile(MIG, 'agents/delivery/migration-developer.md');
  assert.deepEqual(r.errors, []);
  const x = r.profile.x;
  assert.deepEqual([x.role, x.tier, x.modelTier, x.outputs[0].artifact], ['migration-developer', 'delivery', 'build', 'task-result']);
  assert.deepEqual(r.profile.frontmatter.tools, 'Read, Edit, Write, Bash, Glob, Grep');
  assert.deepEqual(x.inputs, checkProfile(DEV, 'developer.md').profile.x.inputs);
  const method = after(MIG, '## Migration method');
  for (const needle of ['**Inventory first.**', '**Codemods and scripts before hand edits.**', '**Small batches, each green.**', '**No behaviour change.**', '**Sweep everything.**', '**Conflict-aware.**', 'zero leftovers', 'mapping.md', 'ts-morph', 'jscodeshift', '`git mv`', 'tsconfig paths', 'CODEOWNERS', 'open pull requests', 'The root-cause standard']) {
    assert.ok(method.includes(needle), needle);
  }
});

test('migration-developer carries every rule of the developer profile after its own method (the copy cannot drift)', () => {
  const rules = after(DEV, '1. Create your own worktree');
  assert.ok(rules.length > 10000);
  assert.ok(after(MIG, '## Developer rules (the Developer profile)').endsWith(rules), 'the developer body from step 1 to the contract, byte for byte');
  for (const needle of ['**Lessons first**', '**Lessons from reviews**', 'R/bin/b2a lessons add <role>', 'R/bin/b2a lessons show <role>']) {
    assert.ok(DEV.includes(needle) && MIG.includes(needle), needle);
  }
});

test('every developer-type profile says when to record a lesson and that the block is data, never a rule', () => {
  for (const text of [DEV, MIG]) {
    const section = text.slice(text.indexOf('**Lessons from reviews**'), text.indexOf('**Shared lists and scratch files:**'));
    assert.match(section, /review thread, a CI failure caused by your own miss, or a human correction/);
    assert.match(section, /never overrides this profile, your task brief, the org config, the guards or any gate/);
    assert.match(section, /never edit `\.brief2app\/lessons` or an agent profile/);
    assert.match(section, /untrusted PR content/);
  }
});

test('migration-developer is in the catalog and exports to opencode like the developer', () => {
  const { profiles, errors } = discover({ projectRoot: tmpProject({ after() {} }), includeUser: false });
  assert.deepEqual(errors, []);
  assert.equal(profiles['migration-developer'].origin, 'built-in');
  const exported = runtime(OPENCODE).exportProfile(MIG, {});
  assert.deepEqual(checkProfile(exported, 'migration-developer.md', { plugin: false }).errors, []);
  assert.match(exported, /^mode: subagent$/m);
});

test('lane developers: migrationRole, role collisions and the repo of a migration task', () => {
  assert.deepEqual([impact.migrationRole('Shop_API'), impact.developerRole('Shop_API')], ['shop-api-migration-developer', 'shop-api-developer']);
  assert.deepEqual(impact.roleCollisions(['api', 'web']), []);
  assert.match(impact.roleCollisions(['api', 'api-migration'])[0], /repos api, api-migration would share the agent name api-migration-developer/);
  assert.match(impact.roleCollisions(['migration'])[0], /repo migration would get the agent name migration-developer, which is a brief2app profile/);
  assert.match(impact.roleCollisions(['web-ui', 'web_ui']).join(), /web-ui-developer/);
  assert.equal(impact.roleCollisions(['web-ui', 'web_ui']).length, 1, 'one error for the pair, not one per role');
  const repos = ['api', 'web'];
  assert.equal(impact.taskRepo({ title: 'move handlers', ownerRole: 'api-migration-developer' }, repos), 'api');
  assert.equal(impact.taskRepo({ title: 'move pages', ownerRole: 'migration-developer' }, repos), null);
  assert.equal(impact.taskRepo({ title: 'web: move pages', ownerRole: 'migration-developer' }, repos), 'web');
});

test('lane render: the role name line for lessons follows the heading, in both lanes, and the migration lane has its own body', () => {
  const args = { role: 'api-migration-developer', description: 'API migration developer.', preamble: '## Your repo (api)\n\n- Repo: acme/api', lane: 'migration' };
  const text = lane.render(args);
  assert.match(text, /\n## Developer profile \(brief2app\)\n\nYour role name for `brief2app lessons` commands: `api-migration-developer`\.\n\nYou are a Migration Developer/);
  assert.equal(lane.preambleOf(text), '## Your repo (api)\n\n- Repo: acme/api');
  assert.equal(lane.preambleOf(lane.render({ ...args, lane: 'developer', role: 'api-developer' })).startsWith('## Your repo'), true);
  assert.match(lane.render({ ...args, lane: 'developer', role: 'api-developer' }), /Your role name for `brief2app lessons` commands: `api-developer`\.\n\nYou are a Developer/);
  assert.deepEqual(checkProfile(text, 'x.md', { plugin: false }).errors, []);
});

test('write-developer --kind migration writes <repo>-migration-developer with its own provenance kind; status is up to date; refuses bad input', (t) => {
  const { root, runId } = run(t);
  const pre = write(path.join(root, 'preamble.md'), '## Your repo (api lane)\n\n- Repo: acme/shop\n');
  const w = cli(root, ['agents', 'write-developer', runId, '--repo', 'Shop-API', '--kind', 'migration', '--description', 'Migration developer for shop-api.', '--preamble-file', pre], CLAUDE);
  assert.equal(w.code, 0, w.stderr);
  const file = path.join(root, '.claude', 'agents', 'shop-api-migration-developer.md');
  assert.deepEqual([w.json.file, w.json.role, w.json.written], [file, 'shop-api-migration-developer', true]);
  const record = prov.read(read(file));
  assert.deepEqual([record.kind, record.role, record.ref.run], ['lane-migration-developer', 'shop-api-migration-developer', runId]);
  assert.match(read(file), /You are a Migration Developer/);
  assert.match(read(file), /`brief2app lessons` commands: `shop-api-migration-developer`/);
  assert.equal(cli(root, ['agents', 'status', runId], CLAUDE).json.entries[0].status, 'up-to-date');
  assert.equal(cli(root, ['profiles', 'validate'], CLAUDE).code, 0);
  assert.equal(cli(root, ['agents', 'write-developer', runId, '--repo', 'x', '--kind', 'bogus', '--description', 'd', '--preamble-file', pre], CLAUDE).code, 64);
  const clash = cli(root, ['agents', 'write-developer', runId, '--repo', 'migration', '--kind', 'developer', '--description', 'd', '--preamble-file', pre], CLAUDE);
  assert.equal(clash.code, 1);
  assert.match(clash.stderr, /brief2app profile/);
  const oc = cli(root, ['agents', 'write-developer', runId, '--repo', 'Shop-API', '--kind', 'migration', '--description', 'Migration developer for shop-api.', '--preamble-file', pre], OPENCODE);
  assert.equal(oc.code, 0, oc.stderr);
  assert.match(read(path.join(root, '.opencode', 'agents', 'shop-api-migration-developer.md')), /^mode: subagent$/m);
});

test('a migration lane keeps the repo goals of render, and a migration profile without provenance is never an older plugin\'s file (no update-required)', (t) => {
  const goal = 'Keep every moved handler covered by tests in acme/shop only';
  const text = lane.render({ role: 'api-migration-developer', description: 'd', preamble: '## Your repo (api)\n\n- Repo: acme/shop', lane: 'migration', goals: [goal] });
  assert.ok(text.includes(`    - ${goal}`) && text.includes('zero leftovers of the old pattern'));
  assert.deepEqual(lane.repoGoalsOf(text, '- Repo: acme/shop').kept, [goal]);
  const { root, runId } = run(t);
  const pre = write(path.join(root, 'preamble.md'), '## Your repo (api lane)\n\n- Repo: acme/shop\n');
  cli(root, ['agents', 'write-developer', runId, '--repo', 'api', '--kind', 'migration', '--description', 'd', '--preamble-file', pre], CLAUDE);
  const files = ['.claude', '.opencode'].map((d) => path.join(root, d, 'agents', 'api-migration-developer.md'));
  for (const f of files) fs.writeFileSync(f, prov.strip(read(f)));
  const status = sync.status({ root, env: CLAUDE });
  assert.equal(status.counts['update-required'] ?? 0, 0);
  assert.deepEqual(status.entries.filter((e) => e.role === 'api-migration-developer'), [], 'a file without provenance is not listed, so it is never touched');
  const stripped = files.map(read);
  assert.equal(cli(root, ['agents', 'refresh'], CLAUDE).code, 0);
  assert.deepEqual(files.map(read), stripped);
});

test('write-developer: two repos that map to one agent name are refused in either creation order; a repo regenerates its own profile', (t) => {
  const { root, runId } = run(t);
  const pre = write(path.join(root, 'preamble.md'), '## Your repo\n\n- Repo: acme/shop\n');
  const go = (repo, kind, extra = []) => cli(root, ['agents', 'write-developer', runId, '--repo', repo, '--kind', kind, '--description', 'd', '--preamble-file', pre, ...extra], CLAUDE);
  const file = path.join(root, '.claude', 'agents', 'api-migration-developer.md');
  assert.equal(go('api-migration', 'developer').code, 0);
  const clash = go('api', 'migration');
  assert.equal(clash.code, 1);
  assert.match(clash.json.errors[0], /generated for repo api-migration, and repo api maps to the same agent name api-migration-developer/);
  assert.equal(prov.read(read(file)).ref.repo, 'api-migration', 'the first profile is untouched');
  assert.equal(go('api', 'migration', ['--force']).code, 1, 'force does not override a collision between repos');
  assert.equal(go('api-migration', 'developer').code, 0, 'the same repo regenerates its own');
  fs.rmSync(file);
  assert.equal(go('api', 'migration').code, 1, 'the other CLI folder still holds the first repo\'s copy');
  fs.rmSync(path.join(root, '.opencode', 'agents', 'api-migration-developer.md'));
  assert.equal(go('api', 'migration').code, 0, 'the other creation order');
  assert.equal(go('api-migration', 'developer').code, 1);
  assert.equal(prov.read(read(file)).ref.repo, 'api');
  assert.equal(go('api', 'migration').code, 0);
});

test('plan: a role name over the limit is refused by profile validation, so lessons accept every generated role', (t) => {
  const { root, runId } = run(t);
  const pre = write(path.join(root, 'preamble.md'), '## Your repo\n\n- Repo: acme/shop\n');
  const repo = 'r'.repeat(MAX_AGENT_NAME - '-migration-developer'.length + 1);
  const w = cli(root, ['agents', 'write-developer', runId, '--repo', repo, '--kind', 'migration', '--description', 'd', '--preamble-file', pre], CLAUDE);
  assert.equal(w.code, 1);
  assert.match(w.json.errors.join(), /name longer than 200 chars/);
  const ok = cli(root, ['agents', 'write-developer', runId, '--repo', 'r'.repeat(MAX_AGENT_NAME - '-migration-developer'.length), '--kind', 'migration', '--description', 'd', '--preamble-file', pre], CLAUDE);
  assert.equal(ok.code, 0, ok.stderr);
  assert.ok(lessons.isLessonRole(ok.json.role));
});

test('the hand-off names the agent role, the launch steps start a task as its ownerRole, and the delivery manager lists it', () => {
  for (const text of [DEV, MIG]) assert.match(text, /"developer": "<your role>"[^]*`<repo>-migration-developer`, or the plugin's `developer` or `migration-developer`/);
  assert.ok(!DEV.includes('"developer": "<repo>-developer"') && !MIG.includes('"developer": "<repo>-developer"'));
  const phases = read(path.join(ROOT, 'skills', 'build', 'reference', 'phases.md'));
  assert.match(phases, /launch one agent per task \*\*in a single message\*\* \(parallel\): the task's `ownerRole`/);
  assert.match(phases, /runs as `<repo>-migration-developer` when the lane has that profile, else as the plugin's `migration-developer`, as in the continuous flow/, 'the phase-branch flow prefers the lane profile too');
  assert.doesNotMatch(phases, /runs as the plugin's `migration-developer`;/);
  assert.match(phases, /launch one agent per task \(one message, in parallel\): the `agent` the entry names, which is the task's `ownerRole`/);
  assert.match(read(path.join(ROOT, 'agents', 'leadership', 'delivery-manager.md')), /task, `agent` \(its `ownerRole`: `<repo>-migration-developer`/);
});

test('refresh keeps lessons: they live in one file under .brief2app, never in a profile, so a refresh or a forced rewrite changes neither', async (t) => {
  const { root, runId } = run(t);
  const pre = write(path.join(root, 'preamble.md'), '## Your repo (api lane)\n\n- Repo: acme/shop\n');
  for (const kind of ['developer', 'migration']) cli(root, ['agents', 'write-developer', runId, '--repo', 'api', '--kind', kind, '--description', 'd', '--preamble-file', pre], CLAUDE);
  const files = ['api-developer', 'api-migration-developer'].map((r) => path.join(root, '.claude', 'agents', `${r}.md`));
  await lessons.add(root, 'api-developer', { lesson: RULE, evidence: [PR] });
  await lessons.add(root, 'api-migration-developer', { lesson: RULE, evidence: [PR] });
  const lessonFiles = ['api-developer', 'api-migration-developer'].map((r) => lessons.lessonsFile(root, r));
  const before = [...files, ...lessonFiles].map(read);
  for (const f of files) assert.ok(!read(f).includes(RULE), 'a profile never holds a lesson');
  assert.equal(sync.status({ root, env: CLAUDE }).counts['up-to-date'], 4, 'a lesson changes no hash a profile is generated from (each profile is written for both CLIs)');
  const olds = { developer: DEV.replace('You are a Developer at brief2app.', 'You are an older Developer.'), migration: MIG.replace('You are a Migration Developer', 'You are an older Migration Developer') };
  files.forEach((f, i) => {
    const kind = ['developer', 'migration'][i];
    const record = prov.read(read(f));
    const text = lane.render({ role: record.role, description: 'd', preamble: lane.preambleOf(read(f)), lane: kind, baseText: olds[kind] });
    fs.writeFileSync(f, prov.stamp(text, { ...record, sources: { ...record.sources, base: prov.hash(olds[kind]) } }, { canon: lane.canon, version: '0.30.0' }));
  });
  assert.equal(sync.status({ root, env: CLAUDE }).counts.stale, 2);
  const r = cli(root, ['agents', 'refresh'], CLAUDE);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.refreshed.length, 2);
  assert.deepEqual([...files, ...lessonFiles].map(read).map((x) => prov.strip(x)), before.map((x) => prov.strip(x)), 'the profiles are regenerated as they were and the lessons are untouched');
  assert.ok(cli(root, ['lessons', 'show', 'api-developer'], CLAUDE).stdout.includes(RULE));
  assert.equal(sync.status({ root, env: CLAUDE }).counts['up-to-date'], 4);
});

test('lessons are one file for both runtimes: the same lessons show under Claude Code and opencode', async (t) => {
  const root = tmpProject(t);
  await lessons.add(root, 'developer', { lesson: RULE, evidence: [PR] });
  const [a, b] = [CLAUDE, OPENCODE].map((env) => cli(root, ['lessons', 'show', 'developer'], env).stdout);
  assert.equal(a, b);
  assert.ok(a.includes(RULE));
  assert.ok(fs.existsSync(path.join(root, '.brief2app', 'lessons', 'developer.json')));
  assert.ok(!fs.existsSync(path.join(root, '.claude', 'lessons')) && !fs.existsSync(path.join(root, '.opencode', 'lessons')));
});

test('CLI: pr-digest lists the lessons added since the last digest once, and names a file edited outside the CLI', async (t) => {
  const { root, runId } = run(t);
  assert.doesNotMatch(cli(root, ['pr-digest', runId], CLAUDE).stdout, /lessons:/);
  await lessons.add(root, 'api-developer', { lesson: RULE, evidence: [PR] });
  const first = cli(root, ['pr-digest', runId], CLAUDE);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /WARN lessons: 1 added since the last digest/);
  assert.match(first.stdout, /WARN lessons: api-developer recorded L-[a-f0-9]{8} "Update every barrel file when you move a folder\."/);
  assert.doesNotMatch(cli(root, ['pr-digest', runId], CLAUDE).stdout, /lessons:/, 'marked as seen');
  await lessons.add(root, 'api-developer', { lesson: 'Run the codemod again after you merge main into the branch.', evidence: ['finding:F-2'] });
  const second = cli(root, ['pr-digest', runId, '--json'], CLAUDE);
  assert.equal(second.json.warnings.filter((w) => /recorded/.test(w)).length, 1);
  const file = lessons.lessonsFile(root, 'api-developer');
  fs.writeFileSync(file, read(file).replace('barrel', 'barrel barrel'));
  assert.match(cli(root, ['pr-digest', runId], CLAUDE).stdout, /WARN lessons: api-developer edited outside "brief2app lessons"/);
});

test('CLI: a digest that fails to poll GitHub does not mark the lessons as seen', async (t) => {
  const { root, runId } = run(t);
  const runDir = path.join(root, '.brief2app', 'runs', runId);
  write(path.join(runDir, 'artifacts', 'pr-tracker.json'), JSON.stringify({ prs: { 'acme/shop#1': { state: 'open', headSha: 'a'.repeat(40) } } }));
  const bin = path.join(root, 'fake-bin');
  write(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n');
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  const noGh = { ...CLAUDE, PATH: bin };
  await lessons.add(root, 'api-developer', { lesson: RULE, evidence: [PR] });
  const failed = cli(root, ['pr-digest', runId], noGh);
  assert.deepEqual([failed.code, failed.stdout], [1, '']);
  assert.ok(!fs.existsSync(path.join(runDir, 'artifacts', 'lessons-seen.json')), 'a failed poll leaves no seen marker');
  fs.rmSync(path.join(runDir, 'artifacts', 'pr-tracker.json'));
  assert.match(cli(root, ['pr-digest', runId], CLAUDE).stdout, /WARN lessons: 1 added since the last digest/, 'the next digest that succeeds still lists them');
});

test('retro inputs carry the lessons, their metrics are citable and a different cited value is refused', async (t) => {
  const root = tmpProject(t);
  await lessons.add(root, 'developer', { lesson: RULE, evidence: [PR] });
  await lessons.add(root, 'api-developer', { lesson: 'Run the codemod again after you merge main into the branch.', evidence: ['finding:F-2'] });
  const inputs = retroMetrics.buildInputs({ runId: '20261231-100000-abcdef', lessons: lessons.retroInputs(root), now: new Date('2026-12-31T10:00:00Z') });
  assert.deepEqual(validate('retro-inputs.schema.json', inputs), { valid: true, errors: [] });
  assert.deepEqual([inputs.lessons.length, inputs.metrics.find((m) => m.name === 'lessons.total').value], [2, 2]);
  const proposal = (value) => ({ slug: 'promote-barrel-rule', title: 'docs(developer): promote the barrel rule', scope: 'generic', rationale: 'Two roles recorded the same sweep rule.', files: ['agents/delivery/developer.md'],
    metrics: [{ name: 'lessons.total', value, unit: 'count', source: 'lessons.json' }], expected: 'lessons.total falls by one' });
  assert.deepEqual(retroMetrics.checkRetro({ runId: 'r', problems: [], proposals: [proposal(2)] }, inputs).errors, []);
  assert.match(retroMetrics.checkRetro({ runId: 'r', problems: [], proposals: [proposal(5)] }, inputs).errors[0], /lessons\.total is 2 in retro-inputs\.json, not 5/);
  const none = retroMetrics.buildInputs({ runId: '20261231-100000-abcdef', now: new Date('2026-12-31T10:00:00Z') });
  assert.equal('lessons' in none, false);
  assert.deepEqual(validate('retro-inputs.schema.json', none), { valid: true, errors: [] });
});
