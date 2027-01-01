// The guard decision corpus (restructure commit 1): every line is one tool call or stop event and the decision the guards
// give today, with the exact reason text, replayed through the Claude Code hook scripts and through the opencode plugin. The
// guard refactor (policy engine, host shims) must keep every line identical on both hosts. A new denial or allowance from a
// live run is one more line. Lines hold the input only until `UPDATE_GOLDEN=1 node --test test/corpus/guard-corpus.test.mjs`
// records the answer; review the diff of `expect` before committing it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../helpers.mjs';
import { workspace, claudeDecision, claudeStop, opencodeDecision, opencodeStop, loadGuards } from './guard-harness.mjs';

const FILE = path.join(ROOT, 'test', 'corpus', 'guard-decisions.jsonl');
const update = process.env.UPDATE_GOLDEN === '1';
const lines = fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const isStop = (l) => l.event === 'subagent-stop' || l.event === 'stop';

async function inChunks(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

test('the corpus has unique ids, and covers both allowed and denied calls on every fixture', () => {
  const ids = lines.map((l) => l.id);
  assert.equal(new Set(ids).size, ids.length, 'duplicate ids');
  assert.ok(lines.length >= 300, `${lines.length} lines`);
  assert.ok(lines.some((l) => l.expect?.decision === 'deny') && lines.some((l) => l.expect?.decision === 'allow'));
});

test('every corpus line gets the recorded decision from Claude Code and from opencode', async (t) => {
  const w = workspace();
  t.after(() => w.cleanup());
  const guards = await loadGuards();
  const pre = lines.filter((l) => !isStop(l));
  const stops = lines.filter(isStop);
  const claude = new Map(await inChunks(pre, 8, async (l) => [l.id, await claudeDecision(l, w)]));
  const claudeStops = new Map();
  for (const l of stops) claudeStops.set(l.id, await claudeStop(l, w));
  const failures = [];
  const recorded = lines.map((l) => ({ ...l, expect: isStop(l) ? claudeStops.get(l.id) : claude.get(l.id) }));
  if (update) fs.writeFileSync(FILE, `${recorded.map((l) => JSON.stringify(l)).join('\n')}\n`);
  for (const l of update ? recorded : lines) {
    if (!l.expect) { failures.push(`${l.id}: no expect recorded`); continue; }
    const got = isStop(l) ? claudeStops.get(l.id) : claude.get(l.id);
    try { assert.deepEqual(got, l.expect); } catch { failures.push(`${l.id} [claude-code]: got ${JSON.stringify(got)}\n   want ${JSON.stringify(l.expect)}`); }
    if (isStop(l)) {
      if (l.hosts && !l.hosts.includes('opencode')) continue;
      const prompt = l.event === 'subagent-stop' ? await opencodeStop(l, w, guards) : null;
      if (prompt !== l.expect.artifact) failures.push(`${l.id} [opencode]: got ${JSON.stringify(prompt)}\n   want ${JSON.stringify(l.expect.artifact)}`);
      continue;
    }
    const oc = await opencodeDecision(l, w, guards);
    if (oc === null) continue;
    try { assert.deepEqual(oc, l.expect); } catch { failures.push(`${l.id} [opencode]: got ${JSON.stringify(oc)}\n   want ${JSON.stringify(l.expect)}`); }
  }
  assert.deepEqual(failures, []);
});
