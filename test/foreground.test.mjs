import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, write } from './helpers.mjs';
import * as st from '../lib/core/run/state.mjs';
import { policyGuard as policy } from '../lib/hosts/claude-code/hook-shim.mjs';
import { foregroundReason } from '../lib/policy/rules/foreground.mjs';
import { artifactCheck as artifactDecide } from '../lib/hosts/claude-code/hook-shim.mjs';
import { readTranscript } from '../lib/hosts/claude-code/transcripts.mjs';
import { openShellsAtStop, MAX_SHELL_BLOCKS } from '../lib/policy/rules/artifact-contract.mjs';

const denied = (r) => JSON.parse(r.stdout || '{}').hookSpecificOutput?.permissionDecision === 'deny';
const reason = (r) => JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason;

test('foreground rule: developer and integrator subagents may not background commands or poll', (t) => {
  const root = tmpProject(t);
  st.createRun(root, { runId: '20261208-100000-abcdef' });
  const bash = (agent_type, command, extra = {}) => policy({ tool_name: 'Bash', agent_type, agent_id: 'a1', cwd: root, tool_input: { command, ...extra } });
  const bg = bash('releasebook-developer', 'npx jest', { run_in_background: true });
  assert.ok(denied(bg));
  assert.match(reason(bg), /run_in_background is not allowed: .*600000 ms.*completion notification/);
  const loop = bash('brief2app:delivery:integrator', 'until [ -s /tmp/x/tasks/b1.output ]; do sleep 5; done');
  assert.ok(denied(loop));
  assert.match(reason(loop), /polling loops are not allowed/);
  assert.ok(denied(bash('brief2app:delivery:developer', "timeout 600 bash -c 'until curl -sf localhost:4300; do :; done'")));
  const nap = bash('releasebook-ui-developer', 'sleep 150; tail -c 400 /tmp/x/tasks/b1.output');
  assert.ok(denied(nap));
  assert.match(reason(nap), /sleep of 5 s or more is not allowed/);
  assert.equal(foregroundReason({ tool: 'Bash', agentType: 'brief2app:leadership:delivery-manager', toolInput: { command: 'sleep 60; ls' } }), null, 'other roles may sleep');
  assert.ok(!denied(bash('releasebook-developer', 'ls', { timeout: 600000 })), 'foreground with a timeout is fine');
  assert.ok(!denied(bash('brief2app:leadership:delivery-manager', 'ls', { run_in_background: true })), 'other roles keep the tool default');
  assert.ok(!denied(bash(undefined, 'ls', { run_in_background: true })), 'the main thread (no agent_type) is not affected');
  assert.equal(foregroundReason({ tool: 'Read', agentType: 'api-developer', toolInput: {} }), null);
});

const T = '2026-12-08T10:00:00.000Z';
const lines = (...entries) => `${entries.map((e) => JSON.stringify({ timestamp: T, ...e })).join('\n')}\n`;
const bgShell = (id) => [
  { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'npx playwright test' } }] } },
  { type: 'user', toolUseResult: { backgroundTaskId: id }, message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: `Command was moved to the background (ID: ${id}) after running for 180s.` }] } },
];

test('artifact-check holds a developer that stops with a background shell running, at most twice', (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261208-100000-abcdef' });
  const tr = write(path.join(root, 'tr', 'agent-a1.jsonl'), lines(...bgShell('bplay0001')));
  const done = '```json\n{"status":"blocked","outputs":[],"summary":"x","questions":[{"id":"q1","question":"?"}]}\n```';
  const ev = (agent = 'brief2app:delivery:developer', id = 'a1') => artifactDecide({ hook_event_name: 'SubagentStop', agent_type: agent, agent_id: id, agent_transcript_path: tr, last_assistant_message: done, cwd: root });
  const first = ev();
  assert.equal(JSON.parse(first.stdout).decision, 'block');
  assert.match(JSON.parse(first.stdout).reason, /background shells still running: bplay0001 \(npx playwright test\).*TaskStop/);
  assert.equal(JSON.parse(ev().stdout).decision, 'block');
  assert.equal(ev().stdout, '', `released after ${MAX_SHELL_BLOCKS} holds so a missed notice never traps the agent`);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'logs', 'shell-stop-blocks.json'), 'utf8')), { a1: 2 });
  assert.equal(ev('brief2app:leadership:tech-lead', 'a2').stdout.includes('background shells'), false, 'other roles are not checked');
  const run = { dir };
  fs.appendFileSync(tr, lines({ type: 'attachment', attachment: { prompt: '<task-notification><task-id>bplay0001</task-id><status>completed</status></task-notification>' } }));
  assert.deepEqual(openShellsAtStop({ agentType: 'api-developer', agentId: 'a3', transcriptPath: tr }, run, readTranscript), [], 'completed shell');
  assert.deepEqual(openShellsAtStop({ agentType: 'api-developer', agentId: 'a3' }, run, readTranscript), [], 'no transcript path in the input');
  assert.deepEqual(openShellsAtStop({ agentType: 'api-developer', agentId: 'a3', transcriptPath: path.join(root, 'missing.jsonl') }, run, readTranscript), []);
});
