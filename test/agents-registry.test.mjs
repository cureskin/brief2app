import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registryFile, readRegistry, startAgent, stopAgent } from '../lib/core/delivery/agents-registry.mjs';
import { checkAgents, checkSession } from '../lib/hosts/claude-code/transcripts.mjs';
import { tmpProject, cli, write, FIX } from './helpers.mjs';

const T0 = Date.parse('2026-12-27T10:00:00Z');
const clock = (min) => () => T0 + min * 60000;

const tmpRun = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-reg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('startAgent and stopAgent keep agents-running.json in the documented shape', async (t) => {
  const run = tmpRun(t);
  const file = registryFile(run);
  assert.equal(file, path.join(run, 'artifacts', 'agents-running.json'));
  assert.deepEqual(readRegistry(file), { agents: {} });
  const e = await startAgent(file, { agentId: 'a1b2c3', taskId: 'T1.api', role: 'releasebook-developer', lane: 'api', phase: 'P1', worktree: 'wt/T1.api' }, { now: clock(0) });
  assert.deepEqual(e, { taskId: 'T1.api', lane: 'api', role: 'releasebook-developer', phase: 'P1', startedAt: '2026-12-27T10:00:00.000Z', worktree: path.resolve('wt/T1.api') });
  await startAgent(file, { agentId: 'a9', taskId: 'T1.ui', role: 'brief2app:delivery:integrator' }, { now: clock(1) });
  assert.deepEqual(readRegistry(file).agents.a9, { taskId: 'T1.ui', lane: null, role: 'brief2app:delivery:integrator', phase: null, startedAt: '2026-12-27T10:01:00.000Z', worktree: null });
  const restarted = await startAgent(file, { agentId: 'a9', taskId: 'T1.ui', role: 'brief2app:delivery:integrator' }, { now: clock(5) });
  assert.equal(restarted.startedAt, '2026-12-27T10:05:00.000Z', 'a re-start replaces the entry');
  assert.deepEqual((await stopAgent(file, 'a1b2c3')).taskId, 'T1.api');
  assert.equal(await stopAgent(file, 'a1b2c3'), null);
  assert.deepEqual(Object.keys(readRegistry(file).agents), ['a9']);
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test('registry input is checked and a malformed file is refused', async (t) => {
  const file = registryFile(tmpRun(t));
  await assert.rejects(startAgent(file, { agentId: 'a 1', taskId: 'T1', role: 'r' }), /agentId "a 1"/);
  await assert.rejects(startAgent(file, { agentId: 'a1', taskId: '', role: 'r' }), /taskId ""/);
  await assert.rejects(startAgent(file, { agentId: 'a1', taskId: 'T1' }), /role ""/);
  await assert.rejects(stopAgent(file, '../x'), /agentId/);
  write(file, '{"agents":[]}');
  assert.throws(() => readRegistry(file), /must be a JSON object/);
  write(file, '[]');
  assert.throws(() => readRegistry(file), /must be a JSON object/);
});

test('concurrent starts and stops never lose an entry (file lock)', async (t) => {
  const file = registryFile(tmpRun(t));
  await Promise.all(Array.from({ length: 10 }, (_, i) => startAgent(file, { agentId: `a${i}`, taskId: `T${i}`, role: 'developer' })));
  assert.equal(Object.keys(readRegistry(file).agents).length, 10);
  await Promise.all([0, 2, 4].map((i) => stopAgent(file, `a${i}`)));
  assert.deepEqual(Object.keys(readRegistry(file).agents).sort(), ['a1', 'a3', 'a5', 'a6', 'a7', 'a8', 'a9']);
});

test('agents-health lists registered agents with no recent transcript activity as unknown-liveness, never healthy', async (t) => {
  const run = tmpRun(t);
  const file = registryFile(run);
  const sess = path.join(run, 'sess');
  const transcript = (id, min, name = 'Read') => {
    const f = write(path.join(sess, 'subagents', `agent-${id}.jsonl`), `${JSON.stringify({ type: 'assistant', timestamp: new Date(T0 + min * 60000).toISOString(), message: { content: [{ type: 'tool_use', id: 't', name, input: {} }] } })}\n`);
    fs.utimesSync(f, new Date(T0 + min * 60000), new Date(T0 + min * 60000));
  };
  transcript('aactive', 50);
  transcript('aquiet', 5, 'SubagentHandback');
  transcript('aidle', 0);
  for (const [id, min] of [['aactive', 0], ['aquiet', 0], ['anone', 0], ['afresh', 40], ['aidle', 0]]) {
    await startAgent(file, { agentId: id, taskId: `T.${id}`, role: 'api-developer', lane: 'api' }, { now: clock(min) });
  }
  const now = T0 + 55 * 60000;
  const r = checkAgents({ dir: sess, registryFile: file, now, staleMinutes: 30 });
  const byId = Object.fromEntries(r.flagged.map((f) => [f.agentId, f]));
  assert.deepEqual(Object.keys(byId).sort(), ['aidle', 'anone', 'aquiet']);
  assert.deepEqual(byId.aidle.reasons, ['idle'], 'a transcript flag keeps its reason');
  assert.equal(byId.aidle.taskId, 'T.aidle', 'and gains the registry fields');
  assert.deepEqual(byId.anone, { agentId: 'anone', agentType: 'api-developer', reasons: ['unknown-liveness'], taskId: 'T.anone', lane: 'api', role: 'api-developer', phase: null, startedAt: '2026-12-27T10:00:00.000Z', worktree: null, lastActivityAt: null, lastActivityMinutes: null });
  assert.deepEqual([byId.aquiet.reasons, byId.aquiet.lastActivityMinutes], [['unknown-liveness'], 50], 'returned but still registered: not running, not healthy');

  const noTranscripts = checkAgents({ dir: path.join(run, 'missing'), registryFile: file, now, staleMinutes: 30 });
  assert.match(noTranscripts.warning, /no subagent transcripts/);
  assert.deepEqual(noTranscripts.flagged.map((f) => f.agentId).sort(), ['aactive', 'aidle', 'anone', 'aquiet']);
  const noSession = checkSession({ projectRoot: run, session: '', registryFile: file, now, staleMinutes: 30 });
  assert.match(noSession.warning, /no session id/);
  assert.equal(noSession.flagged.length, 4, 'another runtime without transcripts still sees the registry');
});

test('cli: agents start, list, stop, and agents-health reads the registry', (t) => {
  const root = tmpProject(t);
  const run = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(run.code, 0, run.stderr);
  const { runId, runDir } = run.json;
  const started = cli(root, ['agents', 'start', runId, 'T1.api', '--agent-id', 'a77', '--role', 'releasebook-developer', '--lane', 'api', '--phase', 'P1', '--worktree', '/w/T1.api']);
  assert.equal(started.code, 0, started.stderr);
  assert.deepEqual([started.json.agentId, started.json.taskId, started.json.worktree], ['a77', 'T1.api', '/w/T1.api']);
  assert.deepEqual(Object.keys(cli(root, ['agents', 'list', runId]).json.agents), ['a77']);
  const old = JSON.parse(fs.readFileSync(registryFile(runDir), 'utf8'));
  old.agents.a77.startedAt = '2026-01-01T00:00:00.000Z';
  fs.writeFileSync(registryFile(runDir), JSON.stringify(old));
  const health = cli(root, ['agents-health', runId], { CLAUDE_CONFIG_DIR: path.join(root, '.claude-config') });
  assert.equal(health.code, 0, health.stderr);
  assert.deepEqual(health.json.flagged.map((f) => [f.agentId, f.reasons]), [['a77', ['unknown-liveness']]]);
  assert.equal(cli(root, ['agents', 'stop', runId, '--agent-id', 'a77']).json.stopped.taskId, 'T1.api');
  assert.deepEqual(cli(root, ['agents', 'list', runId]).json, { agents: {} });
  for (const bad of [['agents', 'kill', runId], ['agents', 'stop', runId], ['agents', 'start', runId, 'T1', '--agent-id', 'a1'], ['agents', 'start', runId, '--agent-id', 'a1', '--role', 'r'], ['agents', 'start', runId, 'T1', 'T2', '--agent-id', 'a1', '--role', 'r']]) {
    assert.equal(cli(root, bad).code, 64, bad.join(' '));
  }
});
