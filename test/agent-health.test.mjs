import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPollingLoop, isBlindSleep, isPatternKill, isForegroundRole, stallKeys } from '../lib/core/delivery/agent-health.mjs';
import { analyzeTranscript, endedAgents, checkAgents, checkSession, projectTranscriptDir } from '../lib/hosts/claude-code/transcripts.mjs';
import { tmpProject, cli, FIX } from './helpers.mjs';

const T0 = Date.parse('2026-12-08T10:00:00Z');
const at = (min) => new Date(T0 + min * 60000).toISOString();
const bash = (id, command, min, extra = {}) => ({ type: 'assistant', timestamp: at(min), message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command, ...extra } }] } });
const tool = (id, name, input, min) => ({ type: 'assistant', timestamp: at(min), message: { content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, text, min, toolUseResult) => ({ type: 'user', timestamp: at(min), ...(toolUseResult ? { toolUseResult } : {}), message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
const bgStarted = (id, shell, min) => result(id, `Command running in background with ID: ${shell}. Output is being written to: /tmp/x/tasks/${shell}.output`, min, { backgroundTaskId: shell, stdout: '' });
const notice = (shell, status, min) => ({ type: 'attachment', timestamp: at(min), attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: `<task-notification>\n<task-id>${shell}</task-id>\n<status>${status}</status>\n</task-notification>` } });
const handback = (min) => tool(`h${min}`, 'SubagentHandback', { message: 'done' }, min);

test('isPollingLoop: until/while with sleep, and timeout N bash -c until; plain loops and sleeps are fine', () => {
  for (const loop of [
    'until [ -s /tmp/x/tasks/b1.output ]; do sleep 10; done',
    'while ! grep -q done log.txt; do sleep 5; done; cat log.txt',
    'cd wt && until curl -sf localhost:4300; do sleep 1; done',
    "timeout 600 bash -c 'until rg -q PASS out.log; do :; done'",
    "timeout -k 5 300 sh -c \"until test -f x; do true; done\"",
    'for i in 1 2; do while pgrep jest; do sleep 2; done; done',
  ]) assert.equal(isPollingLoop(loop), true, loop);
  for (const ok of [
    'npx jest src/a.unit.test.ts', 'sleep 2', 'while read f; do echo "$f"; done < files.txt', 'echo "until we sleep"',
    'git log --until=yesterday', 'timeout 600 npx playwright test e2e/my-work.spec.ts', '', undefined,
  ]) assert.equal(isPollingLoop(ok), false, String(ok));
});

test('isBlindSleep: sleep of 5 s or more in command position; short sleeps and text are fine', () => {
  for (const c of ['sleep 150; tail -c 400 /tmp/x/tasks/b1.output', 'cd wt && sleep 5 && cat log', 'sleep 2m', 'npx jest a.test.ts; sleep 30', 'sleep 7.5']) assert.equal(isBlindSleep(c), true, c);
  for (const c of ['sleep 2', 'sleep 1; curl -sf localhost:4961', 'echo "sleep 60"', 'grep -n sleep src/a.ts', 'npx jest --testNamePattern=sleep', '', undefined]) assert.equal(isBlindSleep(c), false, String(c));
});

test('isPatternKill: kills by name or port; PID kills, Nx stop commands and quoted text are fine', () => {
  for (const c of [
    'pkill -f node', 'killall node', 'kill $(pgrep -f jest)', 'kill -9 $(pidof node)', 'fuser -k 4300/tcp', 'fuser -km 4300/tcp',
    'fuser --kill -n tcp 4300', 'cd wt && pkill -f "nx daemon"', 'sudo killall -9 node', 'FOO=1 timeout 5 pkill jest', '/usr/bin/pkill node',
    'kill `pgrep jest`', 'kill -TERM $(lsof -t -i :4300)', 'pgrep -f jest | xargs kill', 'pgrep -f jest | xargs -r kill -9',
    "bash -c 'pkill -f node'", 'sh -c "killall node"', 'eval pkill node', 'npx kill-port 4300', 'npm exec kill-port 4300', 'killall5 -9',
    'echo "unbalanced; pkill node',
  ]) assert.equal(isPatternKill(c), true, c);
  for (const c of [
    'kill 12345', 'kill -TERM 12345', 'kill $(cat .server.pid)', 'npx nx daemon --stop', 'NX_DAEMON=false npx nx test x', 'echo "pkill"',
    "git commit -m 'never pkill -f node'", 'grep -rn killall docs', 'pgrep -f jest', 'fuser 4300/tcp', 'ps -eo pid,args | grep jest',
    'kill $(cat app.pid); ps -p 12', 'cat pids | xargs echo', 'npx jest kill.test.ts', 'bash -c "npm test"', '', undefined,
  ]) assert.equal(isPatternKill(c), false, String(c));
});

test('isForegroundRole: developers, per-repo developers and integrators', () => {
  for (const r of ['brief2app:delivery:developer', 'releasebook-developer', 'brief2app:delivery:integrator', 'api-integrator']) assert.equal(isForegroundRole(r), true, r);
  for (const r of ['brief2app:leadership:delivery-manager', 'general-purpose', 'brief2app:delivery:qa', '', undefined]) assert.equal(isForegroundRole(r), false, String(r));
});

test('analyzeTranscript: open shells, completions, stops, polling loops and a return while a shell runs', () => {
  const t = analyzeTranscript([
    { type: 'user', timestamp: at(0), message: { content: 'task brief' } },
    bash('t1', 'npx jest', 1), bgStarted('t1', 'bjest0001', 4),
    bash('t2', 'npx playwright test', 5), result('t2', 'Command did not complete within its 180s timeout and was moved to the background (ID: bplay0002)', 8),
    bash('t3', 'npm run lint', 9), bgStarted('t3', 'blint0003', 9),
    bash('t4', 'until [ -s /tmp/x/tasks/bjest0001.output ]; do sleep 5; done', 10), result('t4', 'ok', 20, { stdout: 'ok' }),
    notice('bjest0001', 'completed', 21),
    tool('t5', 'TaskStop', { task_id: 'blint0003' }, 22), result('t5', 'stopped', 22, {}),
    { type: 'user', timestamp: at(23), message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: 'Command running in background with ID: bquoted00 quoted in output' }] }, toolUseResult: { stdout: 'quoted' } },
    handback(30),
  ]);
  assert.equal(t.shellsStarted, 3);
  assert.deepEqual(t.openShells.map((s) => [s.id, s.command]), [['bplay0002', 'npx playwright test']]);
  assert.equal(t.pollingLoops, 1);
  assert.match(t.lastLoop, /^until \[ -s/);
  assert.equal(t.returned, true);
  assert.deepEqual(t.returnedWithShells, ['bplay0002']);
  assert.equal(t.lastToolAt, at(30));
  const later = analyzeTranscript([bash('t1', 'x', 1), bgStarted('t1', 'bshell001', 2), handback(3), { type: 'user', timestamp: at(4), message: { content: `<task-notification><task-id>bshell001</task-id><status>failed</status></task-notification>` } }]);
  assert.deepEqual([later.openShells, later.returnedWithShells], [[], ['bshell001']]);
  const endTurn = analyzeTranscript([bash('t1', 'x', 1), { type: 'assistant', timestamp: at(2), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }]);
  assert.equal(endTurn.returned, true);
  const resumed = analyzeTranscript([handback(1), bash('t2', 'git status', 2)]);
  assert.equal(resumed.returned, false, 'a re-invoked agent runs again');
  const textNotice = analyzeTranscript([bash('t1', 'x', 1), bgStarted('t1', 'bshell002', 2), { type: 'user', timestamp: at(3), message: { content: [{ type: 'text', text: '<task-id>bshell002</task-id><status>completed</status>' }] } }]);
  assert.deepEqual(textNotice.openShells, []);
});

function session(t, agents, { mainLines = [] } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-health-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const sub = path.join(base, 'sess', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  for (const [id, { lines, meta, mtimeMin }] of Object.entries(agents)) {
    const f = path.join(sub, `agent-${id}.jsonl`);
    fs.writeFileSync(f, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n{"partial`);
    if (meta) fs.writeFileSync(path.join(sub, `agent-${id}.meta.json`), JSON.stringify(meta));
    const m = new Date(T0 + (mtimeMin ?? 0) * 60000);
    fs.utimesSync(f, m, m);
  }
  fs.writeFileSync(path.join(base, 'sess.jsonl'), mainLines.map((l) => JSON.stringify(l)).join('\n') + (mainLines.length ? '\n' : ''));
  return base;
}

test('checkAgents flags idle, looping and shell-holding agents; skips healthy, old and ended ones', (t) => {
  const ID = (n) => `a${String(n).repeat(16)}`;
  const base = session(t, {
    [ID(1)]: { lines: [bash('t1', 'npx jest', 0)], meta: { agentType: 'api-developer', description: 'T1' }, mtimeMin: 0 },
    [ID(2)]: { lines: [bash('t1', 'until [ -s f ]; do sleep 5; done', 50)], meta: { agentType: 'brief2app:delivery:integrator' }, mtimeMin: 50 },
    [ID(3)]: { lines: [bash('t1', 'npx jest', 40), bgStarted('t1', 'bjest0001', 43), handback(44)], mtimeMin: 44 },
    [ID(4)]: { lines: [bash('t1', 'npx jest', 50), handback(51)], mtimeMin: 51 },
    [ID(5)]: { lines: [bash('t1', 'npx jest', 0)], mtimeMin: -600 },
    [ID(6)]: { lines: [bash('t1', 'npx jest', 0), bgStarted('t1', 'bjest0006', 1), handback(2)], mtimeMin: 2 },
    [ID(7)]: { lines: [bash('t1', 'npx jest', 50), bgStarted('t1', 'bjest0007', 50)], mtimeMin: 50 },
    [ID(8)]: { lines: [bash('t1', 'npx jest', 10), bgStarted('t1', 'bjest0008', 10)], mtimeMin: 10 },
  }, { mainLines: [{ type: 'user', timestamp: at(5), message: { content: `<task-notification>\\n<task-id>${ID(6)}</task-id>\\n<status>completed</status>` } }] });
  const cacheFile = path.join(base, 'cache.json');
  const r = checkAgents({ dir: path.join(base, 'sess'), mainFile: path.join(base, 'sess.jsonl'), cacheFile, now: T0 + 55 * 60000, staleMinutes: 30, withinHours: 6 });
  const byId = Object.fromEntries(r.flagged.map((f) => [f.agentId, f]));
  assert.deepEqual(Object.keys(byId).sort(), [ID(1), ID(2), ID(3), ID(8)]);
  assert.deepEqual(byId[ID(1)].reasons, ['idle']);
  assert.equal(byId[ID(1)].lastToolMinutes, 55);
  assert.deepEqual([byId[ID(1)].agentType, byId[ID(1)].description], ['api-developer', 'T1']);
  assert.deepEqual(byId[ID(2)].reasons, ['pollingLoop']);
  assert.deepEqual(byId[ID(3)].reasons, ['returnedWithShells']);
  assert.equal(byId[ID(3)].openShells[0].minutes, 12);
  assert.deepEqual(byId[ID(8)].reasons, ['idle', 'openShells']);
  assert.deepEqual(stallKeys(r.flagged), [`${ID(1)}:idle`, `${ID(2)}:pollingLoop`, `${ID(3)}:returnedWithShells`, `${ID(8)}:idle,openShells`]);
  const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
  assert.equal(cache.ended[ID(6)].status, 'completed');
  assert.ok(cache.offset > 0);
});

test('endedAgents reads the main transcript incrementally and restarts after truncation', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-main-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const main = path.join(dir, 'main.jsonl');
  const line = (id, status, min) => `${JSON.stringify({ type: 'user', timestamp: at(min), message: { content: `<task-notification><task-id>${id}</task-id><status>${status}</status>` } })}\n`;
  fs.writeFileSync(main, line('aaaaaaaaaaaaaaaa1', 'completed', 1) + line('bshell001', 'completed', 1) + '{"partial');
  const first = endedAgents(main, {});
  assert.deepEqual(Object.keys(first.ended), ['aaaaaaaaaaaaaaaa1'], 'shell ids are not agents');
  fs.appendFileSync(main, `"}\n${line('aaaaaaaaaaaaaaaa2', 'killed', 2)}`);
  const second = endedAgents(main, first);
  assert.deepEqual(Object.keys(second.ended).sort(), ['aaaaaaaaaaaaaaaa1', 'aaaaaaaaaaaaaaaa2']);
  fs.writeFileSync(main, line('aaaaaaaaaaaaaaaa3', 'running', 3));
  assert.equal(endedAgents(main, second).ended.aaaaaaaaaaaaaaaa3, undefined, 'a running notice is not an end');
  assert.deepEqual(endedAgents(path.join(dir, 'missing.jsonl'), {}).offset, 0);
});

test('checkSession and the agents-health CLI find the transcripts from the run lock', (t) => {
  assert.match(checkSession({ projectRoot: '/p', session: '' }).warning, /no session id/);
  assert.equal(projectTranscriptDir('/home/u/my.proj', { CLAUDE_CONFIG_DIR: '/c' }), path.join('/c', 'projects', '-home-u-my-proj'));
  const missing = checkAgents({ dir: '/nonexistent-b2a' });
  assert.match(missing.warning, /no subagent transcripts/);

  const dir = tmpProject(t);
  const config = path.join(dir, '.claude-config');
  const run = cli(dir, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(run.code, 0, run.stderr);
  const { runId } = run.json;
  const sub = path.join(projectTranscriptDir(dir, { CLAUDE_CONFIG_DIR: config }), 'test-session', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-aloop.jsonl'), `${JSON.stringify({ ...bash('t1', 'while true; do sleep 1; done', 0), timestamp: '2026-01-01T00:00:00Z' })}\n`);
  const r = cli(dir, ['agents-health', runId], { CLAUDE_CONFIG_DIR: config, B2A_SESSION: 'test-session' });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.json.session, 'test-session');
  assert.deepEqual(r.json.flagged.map((f) => [f.agentId, f.reasons]), [['aloop', ['idle', 'pollingLoop']]]);
  const bad = cli(dir, ['agents-health', runId, '--stale-minutes', '0']);
  assert.equal(bad.code, 64);
});
