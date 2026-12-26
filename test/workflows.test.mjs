import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './helpers.mjs';

// Workflow scripts run in the Workflow sandbox (top-level await/return, injected globals,
// no imports, no Date.now/Math.random). Check syntax + those constraints + agent names.
const AsyncFunction = (async () => {}).constructor;
const dir = path.join(ROOT, 'workflows');

for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
  test(`workflow ${file}`, async () => {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    assert.match(src, /^export const meta = \{/, 'meta must be the first statement');
    assert.doesNotMatch(src, /\bimport\b|Date\.now|Math\.random|new Date\(\)/);
    const meta = src.match(/^export const meta = (\{[\s\S]*?\n\})/)[1];
    assert.doesNotMatch(meta, /\$\{|`/, 'meta must be a pure literal');
    const body = src.replace(/^export const meta = /, 'const meta = ');
    assert.doesNotThrow(() => new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', body));
    const phases = [...meta.matchAll(/title: '([^']+)'/g)].map((m) => m[1]);
    for (const p of src.matchAll(/phase\('([^']+)'\)/g)) assert.ok(phases.includes(p[1]), `phase ${p[1]} in meta`);
    for (const m of src.matchAll(/agentType: [`']brief2app:([a-z]+):([^'`]+)/g)) {
      const role = m[2].replace('${p}', 'smb');
      assert.ok(fs.existsSync(path.join(ROOT, 'agents', m[1], `${role}.md`)), `agent ${m[1]}/${role}`);
    }
  });
}

test('gap-discovery runs personas in parallel, then researcher, then skeptic', async () => {
  const src = fs.readFileSync(path.join(dir, 'gap-discovery.js'), 'utf8').replace(/^export const meta = /, 'const meta = ');
  const order = [];
  const agent = async (prompt, o) => { order.push(o.agentType); return { status: 'done', outputs: [`artifacts/${o.label}.json`], summary: 's' }; };
  const parallel = async (thunks) => Promise.all(thunks.map((f) => f()));
  const run = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', src);
  const r = await run(agent, parallel, null, () => {}, () => {}, { runDir: '/r', checklists: ['/c.md'] }, null, null);
  assert.equal(r.status, 'done');
  assert.deepEqual(order.slice(3), ['brief2app:research:researcher', 'brief2app:research:skeptic']);
  await assert.rejects(run(agent, parallel, null, () => {}, () => {}, undefined, null, null), /runDir/);
});

test('parallel-review runs QA to completion before the reviewers start', async () => {
  const src = fs.readFileSync(path.join(dir, 'parallel-review.js'), 'utf8').replace(/^export const meta = /, 'const meta = ');
  const events = [];
  const agent = async (prompt, o) => { events.push(`start ${o.label}`); await null; events.push(`end ${o.label}`); return { status: 'done', outputs: [], summary: 's' }; };
  const parallel = async (thunks) => Promise.all(thunks.map((f) => f()));
  const run = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', src);
  const r = await run(agent, parallel, null, () => {}, () => {}, { runDir: '/r', phase: 'P1', branch: 'b2a/x/phase-P1' }, null, null);
  assert.deepEqual(events.slice(0, 2), ['start qa', 'end qa']);
  assert.deepEqual(Object.keys(r), ['qa', 'code', 'security', 'observability', 'ux', 'compliance']);
  assert.deepEqual(r.compliance, {});
});

test('parallel-review runs every compliance agent it is given, with or without a UI change', async () => {
  const src = fs.readFileSync(path.join(dir, 'parallel-review.js'), 'utf8').replace(/^export const meta = /, 'const meta = ');
  const run = async (extra) => {
    const calls = [];
    const agent = async (prompt, o) => { calls.push({ type: o.agentType, prompt }); return { status: 'done', outputs: [], summary: o.label }; };
    const parallel = async (thunks) => Promise.all(thunks.map((f) => f()));
    const fn = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', src);
    const r = await fn(agent, parallel, null, () => {}, () => {}, { runDir: '/r', phase: 'P1', branch: 'b2a/x/phase-P1', stage: 'review', ...extra }, null, null);
    return { calls, r };
  };
  for (const changedFiles of [['src/services/a.ts'], ['src/pages/A.tsx']]) {
    const { calls, r } = await run({ changedFiles, complianceAgents: ['compliance-logging', 'compliance-privacy'] });
    assert.deepEqual(Object.keys(r.compliance), ['compliance-logging', 'compliance-privacy']);
    assert.equal(r.compliance['compliance-privacy'].summary, 'compliance-privacy', changedFiles.join());
    assert.equal(r.ux.summary, changedFiles[0].endsWith('.tsx') ? 'ux-review' : 'no UI files changed');
    const privacy = calls.find((c) => c.type === 'compliance-privacy');
    assert.match(privacy.prompt, /Write \/r\/artifacts\/phase-P1\/review-findings-compliance-privacy\.json/);
  }
  await assert.rejects(run({ complianceAgents: ['brief2app:review:code-reviewer'] }), /compliance-<domain> agent names/);
  await assert.rejects(run({ complianceAgents: 'compliance-privacy' }), /compliance-<domain> agent names/);
});

test('parallel-review runs ux-reviewer only when the changed files touch UI', async () => {
  const src = fs.readFileSync(path.join(dir, 'parallel-review.js'), 'utf8').replace(/^export const meta = /, 'const meta = ');
  const reviewed = async (changedFiles) => {
    const labels = [];
    const agent = async (prompt, o) => { labels.push(o.label); return { status: 'done', outputs: [], summary: 's' }; };
    const parallel = async (thunks) => Promise.all(thunks.map((f) => f()));
    const run = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', src);
    const r = await run(agent, parallel, null, () => {}, () => {}, { runDir: '/r', phase: 'P1', branch: 'b2a/x/phase-P1', changedFiles }, null, null);
    return { labels, ux: r.ux };
  };
  for (const ui of [['src/pages/Release.tsx'], ['public/index.html'], ['apps/web/src/components/table.ts', 'README.md'], ['styles/app.scss'],
    ['templates/release.ejs'], ['views/index.pug'], ['src/emails/welcome.hbs'], ['src/App.svelte']]) {
    const { labels, ux } = await reviewed(ui);
    assert.ok(labels.includes('ux-review'), ui.join());
    assert.equal(ux.status, 'done');
  }
  const api = await reviewed(['src/services/release.ts', 'test/release.test.ts']);
  assert.ok(!api.labels.includes('ux-review'));
  assert.equal(api.ux.status, 'skipped', 'review-scope already wrote the empty findings file for this round');
  assert.ok((await reviewed(undefined)).labels.includes('ux-review'), 'no file list: the reviewer checks the diff itself');
});

test('parallel-review stages: qa stops after QA, review starts at the reviewers with the refreshed changedFiles', async () => {
  const src = fs.readFileSync(path.join(dir, 'parallel-review.js'), 'utf8').replace(/^export const meta = /, 'const meta = ');
  const run = async (extra) => {
    const labels = [];
    const agent = async (prompt, o) => { labels.push(o.label); return { status: 'done', outputs: [], summary: 's' }; };
    const parallel = async (thunks) => Promise.all(thunks.map((f) => f()));
    const fn = new AsyncFunction('agent', 'parallel', 'pipeline', 'phase', 'log', 'args', 'budget', 'workflow', src);
    const r = await fn(agent, parallel, null, () => {}, () => {}, { runDir: '/r', phase: 'P1', branch: 'b2a/x/phase-P1', ...extra }, null, null);
    return { labels, r };
  };
  const qa = await run({ stage: 'qa', changedFiles: ['src/services/a.ts'] });
  assert.deepEqual([qa.labels, Object.keys(qa.r)], [['qa'], ['qa']]);
  // QA committed a component test, so the scope run between the stages now reports UI.
  const review = await run({ stage: 'review', changedFiles: ['src/services/a.ts', 'src/components/Button.test.tsx'] });
  assert.ok(!review.labels.includes('qa'));
  assert.deepEqual(review.labels.sort(), ['code-review', 'observability-review', 'security-review', 'ux-review']);
  assert.equal(review.r.qa, null);
  await assert.rejects(run({ stage: 'all' }), /stage is qa or review/);
});

test('phases.md runs review-scope between the QA stage and the review stage', () => {
  const md = fs.readFileSync(path.join(ROOT, 'skills/build/reference/phases.md'), 'utf8');
  const step = md.match(/^4\. Run the `parallel-review` workflow in two stages.*$/m)[0];
  const at = (s) => step.indexOf(s);
  assert.ok(at('stage: "qa"') >= 0 && at('stage: "qa"') < at('B2A review-scope') && at('B2A review-scope') < at('stage: "review"'), step);
  assert.match(step, /`qa`, then `review-scope`, then the reviewers/);
});
