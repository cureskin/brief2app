// Repo links: derived by script from the system map, the system index and the workflow facts; corrected by the mapper
// (never added to); proposed to the org config as an edit that keeps the file as written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, write } from './helpers.mjs';
import { deriveLinks, workflowLinks, applyCorrections, repoLinks, linksDiff, linkLine, CORRECTIONS_FILE, LINK_KINDS } from '../lib/core/project/repo-links.mjs';
import { proposeText, prepareProposal, applyProposal, PROPOSAL_FILE } from '../lib/core/improve/org-proposal.mjs';
import { loadDep } from '../lib/core/setup/deps.mjs';
import { validateLayer, parseYamlSafe } from '../lib/core/config/resolve.mjs';
import { validate } from '../lib/util/validate.mjs';
import { sha256 } from '../lib/util/fsutil.mjs';

const map = (over = {}) => ({
  version: 1, project: 'shop', repos: ['api', 'web', 'worker', 'client', 'infra'].map((name) => ({ name, role: 'x' })),
  calls: [], contracts: [], dataStores: [], queues: [], deployments: [], jobs: [], dependencyIndex: [], flows: [], ...over,
});

test('deriveLinks: calls become http or generated-client links with their evidence; queue, database and unknown vias', () => {
  const links = deriveLinks({ systemMap: map({
    contracts: [{ id: 'CON-api', kind: 'openapi', owner: 'api', consumers: ['web'], generatedClients: [{ repo: 'client' }], operations: ['getOrder', 'listOrders', 'createOrder', 'cancelOrder'] }],
    calls: [
      { from: 'web', to: 'api', via: 'http', contract: 'CON-api' },
      { from: 'worker', to: 'api', via: 'http', description: 'GET /health' },
      { from: 'worker', to: 'web', via: 'graphql' },
      { from: 'api', to: 'worker', via: 'event', contract: 'CON-evt' },
      { from: 'api', to: 'worker', via: 'queue' },
      { from: 'web', to: 'worker', via: 'database' },
      { from: 'web', to: 'client', via: 'package' },
      { from: 'web', to: 'web', via: 'http' },
    ],
  }) });
  assert.deepEqual(links.map(linkLine), [
    'api -> worker (queue: CON-evt)',
    'api -> worker (queue: queue)',
    'web -> api (generated-client: getOrder, listOrders, createOrder)',
    'web -> worker (shared-store: database)',
    'worker -> api (calls-http: GET /health)',
    'worker -> web (calls-http: graphql)',
  ], 'package calls and self calls are not links');
  assert.ok(links.every((l) => LINK_KINDS.includes(l.kind)));
});

test('deriveLinks: stores with an owner link every other user to it, shared ones link each pair once, queues link producers to consumers', () => {
  const links = deriveLinks({ systemMap: map({
    dataStores: [
      { id: 'pg', kind: 'postgres', owner: 'api', readers: ['api', 'web', 'worker'], writers: ['api'], entities: ['orders', 'users', 'items', 'extra'] },
      { id: 'mongodb', kind: 'mongodb', readers: ['web', 'api', 'worker'], writers: ['api', 'web', 'worker'], entities: ['events'] },
      { id: 'lonely', kind: 'redis', readers: ['api'], writers: ['api'] },
    ],
    queues: [
      { id: 'jobs', producers: ['api'], consumers: ['worker', 'web'] },
      { id: 'both', producers: ['api', 'worker'], consumers: ['api', 'worker'] },
      { id: 'self', producers: ['api'], consumers: ['api'] },
    ],
  }) });
  assert.deepEqual(links.map(linkLine), [
    'api -> web (queue: jobs)',
    'api -> web (shared-store: mongodb: events)',
    'api -> worker (queue: both)',
    'api -> worker (queue: jobs)',
    'api -> worker (shared-store: mongodb: events)',
    'web -> api (shared-store: pg: orders, users, items)',
    'web -> worker (shared-store: mongodb: events)',
    'worker -> api (shared-store: pg: orders, users, items)',
  ]);
});

test('deriveLinks: workflow links of the index are kept, duplicates removed, evidence shortened', () => {
  const via = 'x'.repeat(200);
  const links = deriveLinks({ systemMap: map({ calls: [{ from: 'web', to: 'api', via: 'http' }, { from: 'web', to: 'api', via: 'http' }] }), index: { workflowLinks: [{ from: 'api', to: 'infra', kind: 'deploys', via }, { from: 'api', to: 'infra', kind: 'deploys', via }] } });
  assert.equal(links.length, 2);
  assert.equal(links.find((l) => l.kind === 'deploys').via.length, 120);
  assert.equal(links.find((l) => l.kind === 'calls-http').via, 'http');
});

test('workflowLinks: a job that uses, or whose command names, another repo of the project is a ci-workflow or deploys link', () => {
  const wf = (path_, jobs, name) => ({ path: path_, ...(name ? { name } : {}), on: ['push'], jobs });
  const repos = [
    { name: 'api', facts: { repoMap: { remote: 'acme/api' }, workflows: [
      wf('.github/workflows/ci.yml', [{ id: 'test', check: 'test', uses: 'acme/infra/.github/workflows/node-ci.yml@main', runs: [], actions: [] }]),
      wf('.github/workflows/deploy.yml', [{ id: 'ship', check: 'ship', runs: ['gh workflow run roll.yml -R acme/infra'], actions: ['actions/checkout@v4'] }]),
      wf('.github/workflows/stage.yml', [{ id: 'go', check: 'go', environment: 'staging', runs: [], actions: ['acme/web/.github/actions/push@v1'] }]),
      { path: '.github/workflows/broken.yml', error: 'bad yaml' },
    ] } },
    { name: 'web', facts: { repoMap: { remote: 'acme/web' }, workflows: [wf('.github/workflows/ci.yml', [{ id: 'build', check: 'build', runs: ['echo acme/api-docs'], actions: [] }])] } },
    { name: 'infra', facts: { repoMap: { remote: 'acme/infra' } } },
    { name: 'norepo', facts: { repoMap: {} } },
  ];
  assert.deepEqual(workflowLinks(repos).map(linkLine), [
    'api -> infra (ci-workflow: .github/workflows/ci.yml)',
    'api -> infra (deploys: .github/workflows/deploy.yml)',
    'api -> web (deploys: .github/workflows/stage.yml)',
  ], 'acme/api-docs is not acme/api; a repo without a remote cannot be named');
});

test('applyCorrections: remove and edit a link the scripts found; a correction never adds one; every one needs a reason', () => {
  const links = [{ from: 'web', to: 'api', kind: 'calls-http', via: 'http' }, { from: 'api', to: 'worker', kind: 'queue', via: 'jobs' }];
  const key = { from: 'web', to: 'api', kind: 'calls-http', via: 'http' };
  const r = applyCorrections(links, { version: 1, corrections: [
    { ...key, action: 'edit', set: { kind: 'generated-client', via: 'getOrder' }, reason: 'the client package is generated' },
    { from: 'api', to: 'worker', kind: 'queue', via: 'jobs', action: 'remove', reason: 'the queue is never read by the worker' },
  ] });
  assert.deepEqual(r.links.map(linkLine), ['web -> api (generated-client: getOrder)']);
  assert.equal(r.applied.length, 2);
  assert.deepEqual(r.errors, []);
  const bad = applyCorrections(links, { version: 1, corrections: [
    { from: 'web', to: 'worker', kind: 'calls-http', via: 'http', action: 'edit', set: { via: 'x' }, reason: 'invented' },
    { ...key, action: 'edit', set: {}, reason: 'nothing to set' },
  ] });
  assert.match(bad.errors[0], /no link web -> worker .* never adds one/);
  assert.match(bad.errors[1], /"edit" needs set.kind or set.via/);
  assert.equal(bad.links.length, 2);
  assert.equal(applyCorrections(links, null).links.length, 2);
  assert.equal(validate('link-corrections.schema.json', { version: 1, corrections: [{ ...key, action: 'remove' }] }).valid, false, 'a reason is required');
  assert.equal(validate('link-corrections.schema.json', { version: 1, corrections: [{ ...key, action: 'add', reason: 'why' }] }).valid, false, 'there is no add');
});

test('repoLinks: derived then corrected; a link to a repo outside the project is an error; linksDiff compares two lists', () => {
  const systemMap = map({ calls: [{ from: 'web', to: 'api', via: 'http' }, { from: 'api', to: 'worker', via: 'queue' }] });
  const ok = repoLinks({ systemMap, corrections: { version: 1, corrections: [{ from: 'api', to: 'worker', kind: 'queue', via: 'queue', action: 'remove', reason: 'not real' }] } });
  assert.deepEqual([ok.derived, ok.links.map(linkLine), ok.errors], [2, ['web -> api (calls-http: http)'], []]);
  assert.match(repoLinks({ systemMap, repos: ['api', 'web'] }).errors[0], /api -> worker: worker is not a repo of the project/);
  assert.throws(() => repoLinks({ systemMap, corrections: { version: 2, corrections: [] } }), /link-corrections.json/);
  const before = ok.links;
  const after = [...before, { from: 'web', to: 'worker', kind: 'queue', via: 'q' }];
  assert.deepEqual(linksDiff(before, after), { added: [after[1]], removed: [] });
  assert.deepEqual(linksDiff(after, before), { added: [], removed: [after[1]] });
  assert.deepEqual(linksDiff(undefined, before).added, before);
  assert.equal(CORRECTIONS_FILE, 'link-corrections.json');
});

const LINKS = [{ from: 'web', to: 'api', kind: 'generated-client', via: 'CON-api' }];
const LINKS_YAML = '    links:\n      - from: web\n        to: api\n        kind: generated-client\n        via: CON-api\n';

test('proposeText keeps the org file as written: untouched keys, comments, flow style; only the project lines change', () => {
  const text = 'schemaVersion: 1\nengines: { systemMap: off, impact: off }\n# who may approve\nprojects:\n  shop:\n    repos: [api, web]\n    approvers: ["a@x.io"]\n  other:\n    repos: [x]\n';
  const { next, snippet } = proposeText({ text, project: 'shop', repos: ['api', 'web'], links: LINKS });
  assert.equal(next, text.replace('    approvers: ["a@x.io"]\n', `    approvers: ["a@x.io"]\n${LINKS_YAML}`));
  assert.match(snippet, /^projects:\n {2}shop:\n {4}repos:\n {6}- api/);
  assert.doesNotThrow(() => validateLayer(parseYamlSafe(next, 'x'), 'x'));
  assert.equal(proposeText({ text: next, project: 'shop', repos: ['api', 'web'], links: LINKS }).next, next, 'idempotent');
});

test('proposeText: a changed repos list or links block is replaced where it stands, a new project is appended, odd files are re-serialised', () => {
  const grown = proposeText({ text: 'schemaVersion: 1\nprojects:\n  shop:\n    repos: [api]\n    # note\n    links:\n      - from: a\n        to: b\n        kind: queue\n        via: q\n  other:\n    repos: [x]\n', project: 'shop', repos: ['api', 'web'], links: LINKS }).next;
  assert.equal(grown, `schemaVersion: 1\nprojects:\n  shop:\n    repos: [api, web]\n    # note\n${LINKS_YAML}  other:\n    repos: [x]\n`);
  const added = proposeText({ text: 'schemaVersion: 1\nprojects:\n  other:\n    repos: [x]\n', project: 'shop', repos: ['api', 'web'], links: LINKS }).next;
  assert.equal(added, `schemaVersion: 1\nprojects:\n  other:\n    repos: [x]\n  shop:\n    repos: [api, web]\n${LINKS_YAML}`);
  const noLinks = proposeText({ text: 'schemaVersion: 1\nprojects:\n  other:\n    repos: [x]\n', project: 'shop', repos: ['api'], links: [] }).next;
  assert.equal(noLinks, 'schemaVersion: 1\nprojects:\n  other:\n    repos: [x]\n  shop:\n    repos: [api]\n');
  assert.match(proposeText({ text: 'schemaVersion: 1\n', project: 'shop', repos: ['api'], links: [] }).next, /^schemaVersion: 1\nprojects:\n {2}shop:\n {4}repos:\n {6}- api\n$/, 'no projects key: the document is re-serialised');
  assert.match(proposeText({ text: 'schemaVersion: 1\nprojects:\n  shop:\n    repos: [api]\n    links:\n      - from: a\n        to: b\n        kind: queue\n        via: q\n', project: 'shop', repos: ['api'], links: [] }).next, /^schemaVersion: 1\nprojects:\n {2}shop:\n {4}repos:\n {6}- api\n$/, 'links dropped');
  assert.equal(proposeText({ text: 'schemaVersion: 1\nprojects:\n  shop:\n    repos:\n      - api\n', project: 'shop', repos: ['api', 'web'], links: [] }).next.includes('web'), true);
  assert.deepEqual(proposeText({ text: null, project: 'p', repos: ['a'], links: [] }).next, null);
  assert.throws(() => proposeText({ text: 'a: [', project: 'p', repos: ['a'], links: [] }), /does not parse/);
});

test('prepareProposal and applyProposal: a local org file is changed only after approval and only if unchanged; other targets get a proposal and instructions', (t) => {
  const root = tmpProject(t);
  const file = write(path.join(root, '.brief2app', 'org-config.yaml'), 'schemaVersion: 1\nprojects:\n  shop:\n    repos: [api]\n');
  const sources = [{ layer: 'project-file', ref: file, sha256: 'a'.repeat(64) }];
  const before = fs.readFileSync(file, 'utf8');
  const p = prepareProposal(root, { project: 'shop', repos: ['api', 'web'], links: LINKS, sources });
  assert.deepEqual([p.kind, p.changed, p.file], ['local', true, file]);
  assert.match(p.diff, /^diff --git/m);
  assert.match(p.diff, /\+ {4}repos: \[api, web\]/);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'preparing never writes the org config');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.brief2app', 'onboarding', 'shop', PROPOSAL_FILE), 'utf8')).beforeSha256, sha256(before));
  const done = applyProposal(root, 'shop');
  assert.deepEqual([done.status, done.file], ['updated', file]);
  assert.match(fs.readFileSync(file, 'utf8'), /repos: \[api, web\]\n {4}links:/);
  assert.equal(validate('org-config.schema.json', parseYamlSafe(fs.readFileSync(file, 'utf8'), file)).valid, true);

  // The same proposal again says nothing changes.
  const again = prepareProposal(root, { project: 'shop', repos: ['api', 'web'], links: LINKS, sources });
  assert.equal(again.changed, false);
  assert.equal(applyProposal(root, 'shop').status, 'unchanged');

  // The org file changed after the proposal: it is not overwritten.
  prepareProposal(root, { project: 'shop', repos: ['api', 'web', 'worker'], links: LINKS, sources });
  fs.appendFileSync(file, '# edited meanwhile\n');
  const stale = applyProposal(root, 'shop');
  assert.equal(stale.status, 'stale');
  assert.match(stale.instructions, /onboard org-config shop/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /worker/);

  // github: org config: a snippet and instructions, never a write.
  const gh = prepareProposal(root, { project: 'shop', repos: ['api', 'web'], links: LINKS, sources: [{ layer: 'flag', ref: 'github:acme/org/org-config.yaml@main', sha256: 'b'.repeat(64) }] });
  assert.deepEqual([gh.kind, gh.ref], ['github', 'acme/org/org-config.yaml@main']);
  assert.match(gh.instructions, /never pushes.*acme\/org/);
  assert.match(fs.readFileSync(gh.proposalFile, 'utf8'), /^projects:\n {2}shop:\n/);
  assert.deepEqual([applyProposal(root, 'shop').status], ['proposal']);
  // No org config loaded at all.
  const none = prepareProposal(root, { project: 'shop', repos: ['api'], links: [], sources: [] });
  assert.equal(none.kind, 'none');
  assert.match(none.instructions, /no org config file is loaded/);
  assert.equal(applyProposal(tmpProject(t), 'shop').status, 'none');
});

test('proposeText and YAML aliases: a project that defines an anchor is left to a manual proposal, one that only reads an alias is edited alone', () => {
  const owner = 'schemaVersion: 1\nprojects:\n  shop:\n    repos: &repos [api]\n  other:\n    repos: *repos\n';
  const manual = proposeText({ text: owner, project: 'shop', repos: ['api', 'web'], links: [] });
  assert.equal(manual.next, null);
  assert.match(manual.manual, /projects\.shop defines the YAML anchor &repos/);
  assert.match(manual.snippet, /shop:/);
  const whole = proposeText({ text: 'schemaVersion: 1\nprojects:\n  shop: &shop\n    repos: [api]\n  other: *shop\n', project: 'shop', repos: ['api', 'web'], links: [] });
  assert.match(whole.manual, /&shop/);
  // The reader of the alias gets its own list; the project that owns the anchor keeps its value.
  const reader = proposeText({ text: owner, project: 'other', repos: ['api', 'web'], links: [] });
  assert.equal(reader.manual, undefined);
  assert.match(reader.next, /shop:\n {4}repos: &repos \[api\]\n {2}other:\n {4}repos: \[api, web\]\n/);
  const parsed = loadDep('yaml').parse(reader.next);
  assert.deepEqual([parsed.projects.shop.repos, parsed.projects.other.repos], [['api'], ['api', 'web']]);
  // The alias already says the right thing: nothing to change.
  assert.equal(proposeText({ text: owner, project: 'other', repos: ['api'], links: [] }).next, owner);
});
