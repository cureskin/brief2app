// The opencode plugin: opencode's tool and session events mapped onto the guards Claude Code's hooks run. The guards
// are the real ones, on a real run directory; only opencode's plugin context (location, session, tool hook, event
// stream) is a fake, shaped as in opencode 2.x (packages/plugin/src/promise).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, readFix } from './helpers.mjs';
import * as st from '../lib/core/run/state.mjs';
import * as ap from '../lib/core/run/approvals.mjs';
import { writeJson, readJsonl, readJsonIfExists } from '../lib/util/fsutil.mjs';
import { policyGuard as policy } from '../lib/hosts/claude-code/hook-shim.mjs';
import { budgetCheck as budgetDecide } from '../lib/hosts/claude-code/hook-shim.mjs';
import { startAgent, registryFile } from '../lib/core/delivery/agents-registry.mjs';
import * as op from '../lib/hosts/opencode/plugin.mjs';

function setup(t, { g2 = false, budgets = { perRunUsdMax: 10 } } = {}) {
  const root = tmpProject(t);
  const { runId, dir } = st.createRun(root, { runId: '20261231-100000-abcdef' });
  writeJson(path.join(dir, 'effective-config.json'), { config: { budgets }, provenance: {}, sources: [], conflicts: [], warnings: [], resolvedAt: new Date().toISOString() });
  writeJson(path.join(dir, 'artifacts/requirements.json'), readFix('requirements.json'));
  writeJson(path.join(dir, 'artifacts/plan.json'), readFix('plan.json'));
  writeJson(path.join(dir, 'artifacts/architecture.json'), readFix('architecture.json'));
  if (g2) {
    ap.recordDecision(dir, { gate: 'G1', decision: 'approve', approver: 't' });
    ap.recordDecision(dir, { gate: 'G2', decision: 'approve', approver: 't' });
  }
  return { root, runId, dir };
}

const guardsPromise = op.loadGuards();
const fakeCtx = (root, extra = {}) => ({ location: { directory: root }, ...extra });
const handlersFor = async (root, extra = {}) => op.createHandlers({ ctx: fakeCtx(root, extra.ctx), guards: await guardsPromise, env: op.pluginEnv(root), onError: extra.onError });
const call = (event) => ({ sessionID: 'ses_1', agent: 'build', ...event });
const message = (text) => ({ type: 'assistant', content: [{ type: 'text', text }] });
const RESULT = (obj) => `done\n\`\`\`json\n${JSON.stringify(obj)}\n\`\`\``;

test('roleOf, patchPaths and denialReason', () => {
  assert.equal(op.roleOf('developer'), 'developer');
  assert.equal(op.roleOf('leadership/architect'), 'architect');
  assert.equal(op.roleOf('brief2app:review:code-reviewer'), 'code-reviewer');
  assert.equal(op.roleOf(undefined), '');
  assert.deepEqual(op.patchPaths('*** Begin Patch\n*** Add File: a/b.ts\n+x\n*** Update File: c.ts\n*** Move to: d.ts\n*** Delete File: e.ts\n*** End Patch'), ['a/b.ts', 'c.ts', 'd.ts', 'e.ts']);
  assert.deepEqual(op.patchPaths(undefined), []);
  assert.equal(op.denialReason({ stdout: '' }), null);
  assert.equal(op.denialReason({ stdout: JSON.stringify({ systemMessage: 'x' }) }), null);
  assert.equal(op.denialReason({ stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'brief2app: no' } }) }), 'brief2app: no');
  assert.throws(() => op.denialReason({ stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'ask' } }) }), /unexpected guard decision/);
  assert.throws(() => op.denialReason({ stdout: '{broken' }));
});

test('toGuardInput: shell is Bash, edit Edit, write Write, patch MultiEdit with its paths, subagent Agent, the rest keeps its name', () => {
  const dir = '/proj';
  const base = { agent_type: 'developer', agent_id: 'ses_1', cwd: dir };
  const ev = (tool, input) => ({ tool, input, sessionID: 'ses_1', agent: 'developer' });
  assert.deepEqual(op.toGuardInput(ev('shell', { command: 'ls', timeout: 5, background: true, workdir: 'sub' }), dir),
    { ...base, cwd: path.resolve(dir, 'sub'), tool_name: 'Bash', tool_input: { command: 'ls', run_in_background: true, timeout: 5 } });
  assert.equal(op.toGuardInput(ev('shell', { command: 'ls' }), dir).tool_input.run_in_background, false);
  assert.equal(op.toGuardInput(ev('shell', { command: 'ls' }), dir).cwd, dir);
  assert.deepEqual(op.toGuardInput(ev('edit', { path: 'a.ts', oldString: 'a', newString: 'b' }), dir), { ...base, tool_name: 'Edit', tool_input: { file_path: 'a.ts', new_string: 'b' } });
  assert.deepEqual(op.toGuardInput(ev('write', { path: 'a.ts', content: 'c' }), dir), { ...base, tool_name: 'Write', tool_input: { file_path: 'a.ts', content: 'c' } });
  assert.deepEqual(op.toGuardInput(ev('patch', { patchText: '*** Add File: x.ts\n+1' }), dir), { ...base, tool_name: 'MultiEdit', tool_input: { paths: ['x.ts'], content: '*** Add File: x.ts\n+1' } });
  assert.deepEqual(op.toGuardInput(ev('subagent', { agent: 'qa', prompt: 'p' }), dir), { ...base, tool_name: 'Agent', tool_input: { agent: 'qa', prompt: 'p' } });
  assert.deepEqual(op.toGuardInput(ev('read', { path: 'a' }), dir), { ...base, tool_name: 'read', tool_input: { path: 'a' } });
  assert.deepEqual(op.toGuardInput({ tool: 'read', input: 'not an object', agent: 'leadership/qa' }, dir).tool_input, {});
});

test('execute.before without an active run allows every tool', async (t) => {
  const root = tmpProject(t);
  const h = await handlersFor(root);
  await h.beforeTool(call({ tool: 'write', input: { path: path.join(root, 'src/a.ts'), content: 'x' } }));
  await h.beforeTool(call({ tool: 'shell', input: { command: 'git gc' } }));
});

test('execute.before denies what policy-guard denies, with its message: edits before G2, secrets, the approvals log, STOP', async (t) => {
  const { root, dir } = setup(t);
  const h = await handlersFor(root);
  const message = async (event) => h.beforeTool(call(event)).then(() => null, (e) => e.message);
  assert.match(await message({ tool: 'write', input: { path: path.join(root, 'src/a.ts'), content: 'x' } }), /^brief2app: editing .*src\/a\.ts outside \.brief2app\/ before the full plan is approved at G2/);
  assert.match(await message({ tool: 'edit', input: { path: 'src/a.ts', oldString: 'a', newString: 'b' } }), /before the full plan is approved at G2/);
  assert.match(await message({ tool: 'patch', input: { patchText: '*** Begin Patch\n*** Add File: src/new.ts\n+x\n*** End Patch' } }), /before the full plan is approved at G2/);
  assert.equal(await message({ tool: 'write', input: { path: path.join(root, '.brief2app/notes.md'), content: 'x' } }), null);
  assert.match(await message({ tool: 'shell', input: { command: 'echo hi > src/a.ts' } }), /shell redirection to src\/a\.ts before the plan is approved/);
  assert.match(await message({ tool: 'shell', input: { command: 'rm -rf src' } }), /command "rm" can modify files and is not allowed before the plan is approved/);
  assert.equal(await message({ tool: 'shell', input: { command: 'ls src' } }), null);
  assert.match(await message({ tool: 'write', input: { path: path.join(dir, 'approvals.jsonl'), content: 'x' } }), /approvals\.jsonl is append-only/);
  ap.recordDecision(dir, { gate: 'G1', decision: 'approve', approver: 't' });
  ap.recordDecision(dir, { gate: 'G2', decision: 'approve', approver: 't' });
  assert.equal(await message({ tool: 'write', input: { path: path.join(root, 'src/a.ts'), content: 'x' } }), null);
  assert.match(await message({ tool: 'write', input: { path: path.join(root, '.env'), content: 'x' } }), /matches a secret file pattern/);
  assert.match(await message({ tool: 'patch', input: { patchText: '*** Add File: config/.env.production\n+A=1' } }), /matches a secret file pattern/);
  assert.match(await message({ tool: 'write', input: { path: path.join(root, 'a.ts'), content: `ghp_${'x'.repeat(36)}` } }), /looks like a secret/);
  fs.writeFileSync(path.join(root, '.brief2app', 'STOP'), '');
  assert.match(await message({ tool: 'read', input: { path: 'a.ts' } }), /\.brief2app\/STOP exists/);
});

test('execute.before: the message is the one Claude Code shows (the same guard, the same text)', async (t) => {
  const { root } = setup(t);
  const h = await handlersFor(root);
  const input = { path: path.join(root, 'src/a.ts'), content: 'x' };
  const claudeReason = JSON.parse(policy({ tool_name: 'Write', tool_input: { file_path: input.path, content: 'x' }, cwd: root }, { env: op.pluginEnv(root) }).stdout).hookSpecificOutput.permissionDecisionReason;
  await assert.rejects(h.beforeTool(call({ tool: 'write', input })), { message: claudeReason });
});

test('execute.before: git-guard denies repo repair and unchecked pushes, whatever the agent', async (t) => {
  const { root } = setup(t, { g2: true });
  const h = await handlersFor(root);
  await assert.rejects(h.beforeTool(call({ tool: 'shell', input: { command: 'git gc --prune=now' } })), /^Error: brief2app: .*object store/);
  await assert.rejects(h.beforeTool(call({ tool: 'shell', input: { command: 'git push --force origin main' } })), /brief2app:/);
  await h.beforeTool(call({ tool: 'shell', input: { command: 'git status' } }));
  await h.beforeTool(call({ tool: 'read', input: { path: 'a.ts' } }));
});

test('execute.before: the foreground rules apply to developer and integrator subagents by their agent id, not to the main agent', async (t) => {
  const { root } = setup(t, { g2: true });
  const h = await handlersFor(root);
  const as = (agent, input) => h.beforeTool(call({ agent, tool: 'shell', input }));
  await assert.rejects(as('developer', { command: 'npm test', background: true }), /run_in_background is not allowed: developers and integrators run every command in the foreground/);
  await assert.rejects(as('api-developer', { command: 'until curl -sf localhost:4300; do sleep 5; done' }), /polling loops are not allowed/);
  await assert.rejects(as('delivery/integrator', { command: 'sleep 150; tail log' }), /sleep of 5 s or more is not allowed/);
  await assert.rejects(as('developer', { command: 'pkill -f node' }), /pattern kills/);
  await as('developer', { command: 'npm test', timeout: 600000 });
  await as('build', { command: 'npm test', background: true });
  await as('qa', { command: 'sleep 60; ls' });
});

test('execute.before: an exhausted budget denies subagent calls, other tools stay allowed', async (t) => {
  const { root, dir } = setup(t, { g2: true, budgets: { perRunUsdMax: 1 } });
  fs.writeFileSync(path.join(dir, 'ledger.jsonl'), `${JSON.stringify({ timestamp: new Date().toISOString(), role: 'qa', model: 'x/y', inputTokens: 1, outputTokens: 1, usd: 5 })}\n`);
  const h = await handlersFor(root);
  await assert.rejects(h.beforeTool(call({ tool: 'subagent', input: { agent: 'qa', prompt: 'p', description: 'd' } })), /run is blocked: budget/);
  await h.beforeTool(call({ tool: 'read', input: { path: 'a.ts' } }));
});

test('execute.before fails closed when a guard crashes or answers nonsense', async (t) => {
  const root = tmpProject(t);
  const real = await guardsPromise;
  const make = (policy, git = () => ({ stdout: '' })) => op.createHandlers({ ctx: fakeCtx(root), guards: { ...real, policy, git }, env: op.pluginEnv(root) });
  const event = call({ tool: 'shell', input: { command: 'ls' } });
  await assert.rejects(make(() => { throw new Error('boom'); }).beforeTool(event), /brief2app hook error: boom \(failing closed\)/);
  await assert.rejects(make(() => ({ stdout: '{not json' })).beforeTool(event), /failing closed/);
  await assert.rejects(make(() => ({ stdout: '' }), () => ({ stdout: JSON.stringify({ hookSpecificOutput: { permissionDecision: 'ask' } }) })).beforeTool(event), /unexpected guard decision/);
  await make(() => ({ stdout: '' })).beforeTool(event);
});

test('lastAssistantText takes the last assistant message that has text; usageItems takes finished, unseen assistant messages', () => {
  assert.equal(op.lastAssistantText([message('first'), { type: 'user' }, message('second'), { type: 'assistant', content: [{ type: 'tool' }] }]), 'second');
  assert.equal(op.lastAssistantText([{ type: 'user' }]), '');
  assert.equal(op.lastAssistantText(), '');
  const m = (id, extra = {}) => ({ type: 'assistant', id, model: { providerID: 'anthropic', id: 'claude-opus-5-5' }, tokens: { input: 100.4, output: 20, reasoning: 5, cache: { read: 7, write: 3 } }, cost: 0.25, time: { completed: 1 }, ...extra });
  const items = op.usageItems([m('a'), m('seen'), m('open', { time: {} }), m('free', { cost: undefined }), { type: 'user', id: 'u' }, m('bad', { cost: -1 })], { seen: true }, { role: 'qa', phase: 'P1', agentId: 'ses_2', taskId: 'T1' });
  assert.deepEqual(items.map((i) => i.seen), [{ a: true }, { free: true }, { bad: true }]);
  assert.deepEqual(items[0].entry, {
    role: 'qa', runtime: 'opencode', model: 'anthropic/claude-opus-5-5', inputTokens: 100, outputTokens: 25, cacheReadTokens: 7, cacheWriteTokens: 3, usd: 0.25, phase: 'P1', agentId: 'ses_2', taskId: 'T1',
  });
  assert.equal('usd' in items[1].entry, false, 'no cost reported: the ledger prices it');
  assert.equal('usd' in items[2].entry, false, 'a negative cost is not used');
});

test('idle of a subagent: a result that fails the artifact check goes back to the agent, at most three times; a valid one does not', async (t) => {
  const { root, dir } = setup(t, { g2: true });
  const prompts = [];
  const sessions = { sub: { id: 'sub', parentID: 'root', agent: 'tech-lead' } };
  const messages = { sub: [message('I am done')] };
  const ctx = { session: { get: async ({ sessionID }) => sessions[sessionID], context: async ({ sessionID }) => messages[sessionID], prompt: async (p) => prompts.push(p) } };
  const h = await handlersFor(root, { ctx });
  await h.onIdle('sub');
  assert.equal(prompts.length, 1);
  assert.deepEqual(Object.keys(prompts[0]), ['sessionID', 'text']);
  assert.equal(prompts[0].sessionID, 'sub');
  assert.match(prompts[0].text, /^brief2app artifact check failed for tech-lead:\n- Final message must end with a ```json block/);
  await h.onIdle('sub');
  await h.onIdle('sub');
  await h.onIdle('sub');
  assert.equal(prompts.length, op.MAX_REPROMPTS, 'the cap: a result that is never fixed does not loop forever');
  writeJson(path.join(dir, 'artifacts/plan.json'), readFix('plan.json'));
  messages.sub = [message(RESULT({ status: 'done', outputs: ['artifacts/plan.json'], summary: 'x' }))];
  sessions.sub2 = { id: 'sub2', parentID: 'root', agent: 'tech-lead' };
  messages.sub2 = messages.sub;
  await h.onIdle('sub2');
  assert.equal(prompts.length, op.MAX_REPROMPTS, 'a valid result is left alone');
  sessions.other = { id: 'other', parentID: 'root', agent: 'general' };
  messages.other = [message('anything')];
  await h.onIdle('other');
  assert.equal(prompts.length, op.MAX_REPROMPTS, 'a session that is not a brief2app role is ignored');
});

test('idle records the session\'s token usage in the ledger once, tagged with role, phase, agent and task, and stops the run at the limit', async (t) => {
  const { root, dir } = setup(t, { g2: true, budgets: { perRunUsdMax: 1 } });
  const state = st.loadState(dir);
  st.saveState(dir, { ...state, stage: 'build', currentPhase: 'P1' });
  await startAgent(registryFile(dir), { agentId: 'sub', taskId: 'T1.api', role: 'developer', phase: 'P1' });
  const msg = (id, usd) => ({ type: 'assistant', id, content: [], model: { providerID: 'openai', id: 'gpt-5' }, tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }, cost: usd, time: { completed: 1 } });
  const messages = { sub: [message('working'), msg('m1', 0.85)], root: [msg('r1', 0.01)] };
  const sessions = { sub: { id: 'sub', parentID: 'root', agent: 'general' }, root: { id: 'root', agent: 'build' } };
  const ctx = { session: { get: async ({ sessionID }) => sessions[sessionID], context: async ({ sessionID }) => messages[sessionID], prompt: async () => { throw new Error('no prompt expected'); } } };
  const errors = [];
  const h = await handlersFor(root, { ctx, onError: (e) => errors.push(e.message) });
  await h.onIdle('root');
  await h.onIdle('sub');
  await h.onIdle('sub');
  assert.deepEqual(errors, []);
  const ledger = readJsonl(path.join(dir, 'ledger.jsonl'));
  assert.deepEqual(ledger.map((e) => [e.role, e.model, e.usd, e.runtime, e.phase, e.agentId]), [
    ['orchestrator', 'openai/gpt-5', 0.01, 'opencode', 'P1', 'root'],
    ['general', 'openai/gpt-5', 0.85, 'opencode', 'P1', 'sub'],
  ], 'once per message, however often the session goes idle');
  assert.equal(readJsonl(path.join(dir, 'ledger.jsonl')).find((e) => e.agentId === 'sub').taskId, 'T1.api');
  assert.equal(readJsonIfExists(path.join(dir, 'ledger-seen.json')).m1, true);
  messages.sub.push(msg('m2', 0.5));
  await h.onIdle('sub');
  assert.equal(st.loadState(dir).status, 'blocked');
  assert.equal(st.loadState(dir).blockedReason, 'budget');
});

test('an error while handling an idle event is reported, never thrown into the event loop', async (t) => {
  const { root } = setup(t);
  const errors = [];
  const ctx = { session: { get: async () => { throw new Error('session gone'); }, context: async () => [], prompt: async () => {} } };
  const h = await handlersFor(root, { ctx, onError: (e, id) => errors.push([e.message, id]) });
  await h.onIdle('sub');
  assert.deepEqual(errors, [['session gone', 'sub']]);
});

test('budget-check without transcripts or usage items records nothing and still checks the ledger', (t) => {
  const { root, dir } = setup(t, { budgets: { perRunUsdMax: 1 } });
  assert.equal(budgetDecide({ hook_event_name: 'Stop', cwd: root }).stdout, '');
  assert.equal(fs.existsSync(path.join(dir, 'ledger.jsonl')), false);
  const r = budgetDecide({ hook_event_name: 'Stop', cwd: root }, { usageItems: () => [{ entry: { role: 'x', model: 'p/m', inputTokens: 1, outputTokens: 1, usd: 0.9 }, seen: { z: true } }] });
  assert.match(JSON.parse(r.stdout).systemMessage, /budget at 90%/);
  assert.equal(readJsonIfExists(path.join(dir, 'ledger-seen.json')).z, true);
});

test('policy-guard checks every path of a multi-file edit', (t) => {
  const { root } = setup(t, { g2: true });
  const decide = (paths) => JSON.parse(policy({ tool_name: 'MultiEdit', tool_input: { paths, content: 'x' }, cwd: root }, { env: op.pluginEnv(root) }).stdout || '{}').hookSpecificOutput?.permissionDecision;
  assert.equal(decide(['src/a.ts', 'src/b.ts']), undefined);
  assert.equal(decide(['src/a.ts', '.env']), 'deny');
});

test('definition.setup: pins the runtime, makes the dependencies resolvable, registers the tool hook and the idle subscription, and cleans up', async (t) => {
  const { root } = setup(t);
  const savedRuntime = process.env.B2A_RUNTIME;
  t.after(() => { if (savedRuntime === undefined) delete process.env.B2A_RUNTIME; else process.env.B2A_RUNTIME = savedRuntime; });
  const registered = [];
  const idle = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  const events = [
    { type: 'session.status', data: { sessionID: 'a', status: { type: 'busy' } } },
    { type: 'session.status', data: { sessionID: 'b', status: { type: 'idle' } } },
    { type: 'session.status', data: { sessionID: 'c' } },
  ];
  let subscribed;
  const ctx = {
    location: { directory: root },
    tool: { hook: async (name, cb) => { registered.push([name, cb]); return { dispose() {} }; } },
    event: { subscribe: (opts) => { subscribed = opts; return (async function* () { yield* events; })(); } },
    session: { get: async ({ sessionID }) => { idle.push(sessionID); release(); return { id: sessionID, agent: 'build' }; }, context: async () => [], prompt: async () => {} },
  };
  const ensured = [];
  const synced = [];
  const def = op.definition({ root: '/plugin', loadGuardsImpl: async () => ({ ...(await guardsPromise), budget: () => ({ stdout: '' }), artifact: () => ({ stdout: '' }) }), ensure: (a) => ensured.push(a), syncAgents: async (dir) => { synced.push(dir); return []; } });
  assert.equal(def.id, 'brief2app.install');
  const cleanup = await def.setup(ctx);
  await gate;
  assert.equal(process.env.B2A_RUNTIME, 'opencode');
  assert.deepEqual(ensured.map((e) => e.root), ['/plugin']);
  assert.deepEqual(synced, [root], 'the generated agents are brought up to date once, after the dependency step');
  assert.ok(ensured[0].data.endsWith(path.join('opencode', 'brief2app')) || ensured[0].data === process.env.B2A_DATA_DIR, ensured[0].data);
  assert.deepEqual(registered.map(([n]) => n), ['execute.before']);
  assert.deepEqual(subscribed.types, ['session.status']);
  assert.ok(subscribed.signal instanceof AbortSignal);
  assert.deepEqual(idle, ['b'], 'only an idle status is handled');
  await assert.rejects(registered[0][1](call({ tool: 'write', input: { path: path.join(root, 'src/a.ts'), content: 'x' } })), /before the full plan is approved/);
  assert.equal(typeof cleanup, 'function');
  cleanup();
  assert.equal(subscribed.signal.aborted, true);
});

test('pluginEnv pins the runtime and the project root', () => {
  assert.deepEqual(op.pluginEnv('/p', { A: '1', B2A_RUNTIME: 'neutral', B2A_PROJECT_DIR: '/x' }), { A: '1', B2A_RUNTIME: 'opencode', B2A_PROJECT_DIR: '/p' });
});
