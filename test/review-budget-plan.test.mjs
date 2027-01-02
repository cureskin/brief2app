import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, write } from './helpers.mjs';
import * as st from '../lib/core/run/state.mjs';
import * as budget from '../lib/core/budget/budget.mjs';
import { readJsonl } from '../lib/util/fsutil.mjs';
import { budgetCheck as decide } from '../lib/hosts/claude-code/hook-shim.mjs';
import { checkPlan, globsOverlap } from '../lib/core/plan/plan.mjs';
import { normalize } from '../lib/core/plan/gaps.mjs';

const line = (id, model, usage) => `${JSON.stringify({ message: { id, model, usage } })}\n`;

test('usageFromTranscript counts only the increase when a message id grows', () => {
  const opus = 'claude-opus-5-5';
  const r1 = budget.usageFromTranscript(line('m1', opus, { input_tokens: 10, output_tokens: 5 }) + line('m1', opus, { input_tokens: 10, output_tokens: 50 }));
  assert.equal(r1.byModel[opus].outputTokens, 50);
  assert.equal(r1.byModel[opus].inputTokens, 10);
  const seen = r1.seenByModel[opus];
  const r2 = budget.usageFromTranscript(line('m1', opus, { input_tokens: 10, output_tokens: 80 }), seen);
  assert.deepEqual(r2.byModel[opus], { inputTokens: 0, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0 });
  const r3 = budget.usageFromTranscript(line('m1', opus, { input_tokens: 10, output_tokens: 20 }), { m1: r2.seenByModel[opus].m1 });
  assert.deepEqual(r3.ids, [], 'smaller partial is not counted');
  assert.deepEqual(budget.usageFromTranscript(line('m1', opus, { output_tokens: 99 }), new Set(['m1'])).ids, [], 'legacy Set skips id');
});

test('budget-check: growing usage, legacy seen file, failed append keeps ledger consistent', (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261202-100000-abcdef' });
  const seenFile = path.join(dir, 'ledger-seen.json');
  fs.writeFileSync(seenFile, JSON.stringify(['old']));
  const tr = write(path.join(root, 't.jsonl'), line('old', 'claude-opus-5-5', { output_tokens: 1000 }) + line('m1', 'claude-opus-5-5', { output_tokens: 10 }));
  const ev = { hook_event_name: 'Stop', transcript_path: tr, cwd: root };
  decide(ev);
  assert.equal(budget.totals(dir).outputTokens, 10, 'legacy id stays counted');
  fs.appendFileSync(tr, line('m1', 'claude-opus-5-5', { output_tokens: 25 }));
  decide(ev);
  assert.equal(budget.totals(dir).outputTokens, 25);
  assert.deepEqual(JSON.parse(fs.readFileSync(seenFile, 'utf8')).old, null);

  fs.appendFileSync(tr, line('m2', 'claude-opus-5-5', { output_tokens: 5 }) + line('m3', 'claude-haiku-5-5', { output_tokens: 7 }));
  process.env.B2A_PRICES_JSON = '{"claude-haiku-5-5":{"in":-1,"out":-1}}';
  t.after(() => delete process.env.B2A_PRICES_JSON);
  assert.throws(() => decide(ev), /Invalid ledger/);
  delete process.env.B2A_PRICES_JSON;
  decide(ev);
  const entries = readJsonl(path.join(dir, 'ledger.jsonl'));
  assert.equal(budget.totals(dir).outputTokens, 37, 'opus m2 not double-counted, haiku m3 retried');
  assert.equal(entries.filter((e) => e.model === 'claude-haiku-5-5').length, 1);
});

test('unknown model priced at the costliest known model for these counts', () => {
  process.env.B2A_PRICES_JSON = '{"a":{"in":100,"out":0},"b":{"in":0,"out":100}}';
  try {
    assert.equal(budget.estimateUsd('mystery', 1e6, 0), 100);
    assert.equal(budget.estimateUsd('mystery', 0, 1e6), 100);
    assert.equal(budget.estimateUsd('claude-haiku-5-5', 1e6, 0), 0.1, 'known model keeps exact rate');
  } finally {
    delete process.env.B2A_PRICES_JSON;
  }
});

test('checkPlan rejects a plan with no phases', () => {
  assert.deepEqual(checkPlan({ phases: [] }, { requirements: { requirements: [] } }), ['plan has no phases']);
});

test('globsOverlap normalizes .. in ownership globs', () => {
  assert.equal(globsOverlap('src/auth/../tasks/**', 'src/tasks/x.ts'), true);
  assert.equal(globsOverlap('src/auth/../tasks/**', 'src/auth/x.ts'), false);
  assert.equal(globsOverlap('./src/../package.json', 'package.json'), true);
  assert.equal(globsOverlap('src/a/**/../../b/x.ts', 'lib/y.ts'), true, '.. after a wildcard is unbounded');
});

test('gaps normalize keeps non-Latin titles distinct', () => {
  const base = { evidence: ['x'], verification: 'verified', source: 'brief', recommendedPriority: 'should', impact: 'high', effort: 'S', confidence: 'high' };
  const items = [
    { ...base, id: 'GAP-001', title: 'Вход через SSO' },
    { ...base, id: 'GAP-002', title: 'Экспорт в CSV' },
    { ...base, id: 'GAP-003', title: 'вход через sso!' },
  ];
  assert.deepEqual(normalize({ items }).items.map((i) => i.id), ['GAP-001', 'GAP-002']);
});
