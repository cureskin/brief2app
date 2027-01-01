import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detect, runtime, agentProfileDirs, RUNTIMES } from '../lib/hosts/index.mjs';
import * as claude from '../lib/hosts/claude-code/adapter.mjs';
import * as neutral from '../lib/hosts/neutral/adapter.mjs';
import * as opencode from '../lib/hosts/opencode/adapter.mjs';
import { checkSession, projectTranscriptDir, usageFromTranscript } from '../lib/hosts/claude-code/transcripts.mjs';
import * as budget from '../lib/core/budget/budget.mjs';
import { discover } from '../lib/core/profiles/catalog.mjs';
import { tmpProject, cli, FIX, write } from './helpers.mjs';

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-rt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('detect: B2A_RUNTIME wins, else claude-code when Claude Code env is present, else opencode when its env is, else neutral', () => {
  const cases = [
    [{}, 'neutral'],
    [{ CLAUDE_PROJECT_DIR: '/p' }, 'claude-code'],
    [{ CLAUDECODE: '1' }, 'claude-code'],
    [{ CLAUDECODE: '' }, 'neutral'],
    [{ B2A_RUNTIME: 'neutral', CLAUDECODE: '1', CLAUDE_PROJECT_DIR: '/p' }, 'neutral'],
    [{ B2A_RUNTIME: 'claude-code' }, 'claude-code'],
    [{ B2A_RUNTIME: ' claude ' }, 'claude-code'],
    [{ B2A_RUNTIME: '', CLAUDECODE: '1' }, 'claude-code'],
    [{ B2A_RUNTIME: '  ' }, 'neutral'],
    [{ B2A_RUNTIME: 'opencode' }, 'opencode'],
    [{ OPENCODE: '1' }, 'opencode'],
    [{ OPENCODE: 'true' }, 'opencode'],
    [{ OPENCODE: '0' }, 'neutral'],
    [{ OPENCODE: '' }, 'neutral'],
    [{ OPENCODE_SESSION_ID: 'ses_1' }, 'opencode'],
    [{ OPENCODE: '1', CLAUDECODE: '1' }, 'claude-code'], // ambiguous: Claude Code users see no change
    [{ OPENCODE: '1', CLAUDE_PROJECT_DIR: '/p' }, 'claude-code'],
    [{ OPENCODE: '1', CLAUDECODE: '1', B2A_RUNTIME: 'opencode' }, 'opencode'],
    [{ OPENCODE: '1', B2A_RUNTIME: 'neutral' }, 'neutral'],
  ];
  for (const [env, want] of cases) assert.equal(detect(env), want, JSON.stringify(env));
  assert.throws(() => detect({ B2A_RUNTIME: 'cursor' }), /B2A_RUNTIME must be one of claude-code, neutral, opencode, got "cursor"/);
  assert.throws(() => detect({ B2A_RUNTIME: 'toString' }), /must be one of/, 'no prototype keys');
  assert.equal(runtime({ CLAUDECODE: '1' }).id, 'claude-code');
  assert.equal(runtime({}).id, 'neutral');
  assert.equal(runtime({ OPENCODE: '1' }).id, 'opencode');
  assert.deepEqual(Object.keys(RUNTIMES), ['claude-code', 'neutral', 'opencode']);
});

test('neutral adapter: B2A_* env, .brief2app/agents, no capabilities, unsupported results, registry-only agents-health', () => {
  const rt = runtime({ B2A_PROJECT_DIR: '/work/app', B2A_DATA_DIR: '/data', B2A_SESSION: 's1', CLAUDE_PROJECT_DIR: '/ignored', CLAUDE_PLUGIN_DATA: '/ignored', B2A_RUNTIME: 'neutral' });
  assert.equal(rt.id, 'neutral');
  assert.deepEqual([...rt.capabilities], []);
  assert.equal(rt.projectRoot(), path.resolve('/work/app'));
  assert.equal(rt.dataDir(), '/data');
  assert.equal(rt.sessionId(), 's1');
  assert.equal(rt.sessionId('explicit'), 'explicit');
  assert.equal(rt.agentProfilesDir('/r'), path.join('/r', '.brief2app', 'agents'));
  assert.equal(rt.transcripts({ root: '/r', session: 's1' }), null);
  assert.equal(rt.usage({ transcript: '/t.jsonl', seen: {} }), null);
  assert.deepEqual(rt.agentsHealth({ session: 's1' }), {
    flagged: [],
    warning: 'no agent transcripts in the neutral runtime: only the running-agents registry is checked',
  });
  assert.equal(neutral.unsupported('neutral', 'subagentTranscripts', 'x').supported, false);
  assert.deepEqual(rt.telemetryEnv({ run: 'r' }), {});
  const bare = neutral.create({});
  assert.equal(bare.projectRoot('/cwd'), path.resolve('/cwd'));
  assert.equal(bare.projectRoot(), path.resolve(process.cwd()));
  assert.equal(bare.dataDir(), undefined);
  assert.equal(bare.sessionId(), undefined);
});

test('claude adapter: Claude Code env first (B2A_PROJECT_DIR of the run wrapper wins), then the neutral aliases; .claude/agents; its capabilities', () => {
  const rt = claude.create({ CLAUDE_PROJECT_DIR: '/proj', B2A_PROJECT_DIR: '/other', CLAUDE_PLUGIN_DATA: '/pd', B2A_DATA_DIR: '/bd', B2A_SESSION: 's2', CLAUDE_CONFIG_DIR: '/nonexistent-b2a-config' });
  assert.equal(rt.id, 'claude-code');
  assert.deepEqual([...rt.capabilities].sort(), ['hooks', 'otel', 'subagentTranscripts', 'workflows', 'worktreeIsolation']);
  assert.equal(rt.projectRoot('/cwd'), path.resolve('/other'), 'the run wrapper sets B2A_PROJECT_DIR');
  assert.equal(claude.create({ CLAUDE_PROJECT_DIR: '/proj' }).projectRoot('/cwd'), path.resolve('/proj'));
  assert.equal(rt.dataDir(), '/pd');
  assert.equal(rt.sessionId(), 's2');
  assert.equal(rt.agentProfilesDir('/r'), path.join('/r', '.claude', 'agents'));
  const fallback = claude.create({ B2A_PROJECT_DIR: '/b2a', B2A_DATA_DIR: '/bd' });
  assert.equal(fallback.projectRoot('/cwd'), path.resolve('/b2a'));
  assert.equal(fallback.dataDir(), '/bd');
  const bare = claude.create({});
  assert.equal(bare.projectRoot('/cwd'), path.resolve('/cwd'));
  assert.equal(bare.dataDir(), undefined);
  assert.equal(bare.sessionId(), undefined, 'no env fallback for the session: lock ownership unchanged');
  assert.deepEqual(bare.telemetryEnv({}), {}, 'no telemetry config: no export env');
  assert.equal(claude.SESSION_PLACEHOLDER, '${CLAUDE_SESSION_ID}');
  assert.equal(claude.detected({}), false);
});

test('opencode adapter: B2A_* env, .opencode/agents, an opencode data dir, no session fallback, honest capabilities', () => {
  const rt = opencode.create({ B2A_PROJECT_DIR: '/work/app', B2A_DATA_DIR: '/data', B2A_SESSION: 's1', OPENCODE_SESSION_ID: 'ses_child', CLAUDE_PROJECT_DIR: '/ignored' });
  assert.equal(rt.id, 'opencode');
  assert.deepEqual([...rt.capabilities], ['hooks']);
  assert.equal(rt.projectRoot('/cwd'), path.resolve('/work/app'));
  assert.equal(rt.dataDir(), '/data');
  assert.equal(rt.sessionId(), 's1', 'a subagent shell has its own OPENCODE_SESSION_ID: never the lock owner');
  assert.equal(rt.sessionId('explicit'), 'explicit');
  assert.equal(opencode.create({ OPENCODE_SESSION_ID: 'ses_x' }).sessionId(), undefined);
  assert.equal(rt.agentProfilesDir('/r'), path.join('/r', '.opencode', 'agents'));
  assert.equal(opencode.create({ XDG_DATA_HOME: '/xdg' }).dataDir(), path.join('/xdg', 'opencode', 'brief2app'));
  assert.equal(opencode.create({}).dataDir(), path.join(os.homedir(), '.local', 'share', 'opencode', 'brief2app'));
  assert.equal(rt.transcripts({ root: '/r', session: 's1' }), null);
  assert.equal(rt.usage({ transcript: '/t.jsonl' }), null);
  assert.deepEqual(rt.telemetryEnv({ run: 'r' }), {});
  assert.deepEqual(rt.agentsHealth({ session: 's1' }), { flagged: [], warning: 'no agent transcripts in the opencode runtime: only the running-agents registry is checked' });
  assert.equal(typeof rt.exportProfile, 'function');
  assert.equal(neutral.create({}).exportProfile('profile text'), 'profile text', 'one profile format outside opencode: unchanged');
  assert.equal(claude.create({}).exportProfile('profile text'), 'profile text');
  assert.equal(opencode.detected({}), false);
  assert.equal(opencode.detected({ OPENCODE: '1' }), true);
});

test('opencode modelFor: only provider/model names count, else inherit; headless flags carry the model and no spend cap', () => {
  const rt = runtime({ B2A_RUNTIME: 'opencode' });
  const profiles = { qa: { frontmatter: { model: 'haiku' }, x: { modelTier: 'status' } }, architect: { frontmatter: {}, x: { modelTier: 'planning' } } };
  assert.equal(rt.modelFor('qa', { profiles }), 'inherit', 'a Claude model name is not an opencode model');
  assert.equal(rt.modelFor('qa', { profiles, tiers: { status: 'anthropic/claude-haiku-5-5' } }), 'anthropic/claude-haiku-5-5');
  assert.equal(rt.modelFor('architect', { profiles, tiers: { planning: 'opus' }, models: { architect: 'openai/gpt-5#high' } }), 'openai/gpt-5#high');
  assert.deepEqual(rt.modelFor('qa', { profiles, detail: true }), { role: 'qa', modelTier: 'status', model: 'inherit', source: 'fallback' });
  assert.equal(rt.modelFor('qa', { profiles, tiers: { status: 'anthropic/x' }, detail: true }).source, 'agents.tiers');
  assert.deepEqual(rt.headlessArgs({ model: 'anthropic/claude-opus-5-5', maxBudgetUsd: 3 }), ['--model', 'anthropic/claude-opus-5-5']);
  assert.deepEqual(rt.headlessArgs({ model: 'inherit', maxBudgetUsd: 3 }), []);
  assert.deepEqual(rt.headlessArgs(), []);
  const claudeRt = runtime({ CLAUDECODE: '1' });
  assert.equal(claudeRt.modelFor('qa', { profiles, tiers: { status: 'anthropic/x' } }), 'haiku', 'Claude Code skips a provider/model tier');
});

test('modelFor: agents.models, then the profile model, then sonnet (same in both runtimes)', () => {
  const profiles = { qa: { frontmatter: { model: 'haiku' } }, architect: { frontmatter: {} } };
  for (const rt of [runtime({}), runtime({ CLAUDECODE: '1' })]) {
    assert.equal(rt.modelFor('qa', { profiles }), 'haiku');
    assert.equal(rt.modelFor('qa', { profiles, models: { qa: 'opus' } }), 'opus');
    assert.equal(rt.modelFor('architect', { profiles }), 'sonnet');
    assert.equal(rt.modelFor('ghost', { models: { ghost: 'fable' } }), 'fable');
    assert.equal(rt.modelFor('ghost'), 'sonnet');
  }
});

test('claude adapter: transcripts lists a session\'s subagent transcripts; usage reads one transcript', (t) => {
  const dir = tmp(t);
  const config = path.join(dir, 'config');
  const env = { CLAUDE_CONFIG_DIR: config };
  const rt = claude.create(env);
  const sub = path.join(projectTranscriptDir('/proj', env), 's1', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  for (const n of ['agent-b2.jsonl', 'agent-a1.jsonl', 'agent-a1.meta.json', 'notes.txt']) fs.writeFileSync(path.join(sub, n), '');
  assert.deepEqual(rt.transcripts({ root: '/proj', session: 's1' }), [
    { agentId: 'a1', file: path.join(sub, 'agent-a1.jsonl') },
    { agentId: 'b2', file: path.join(sub, 'agent-b2.jsonl') },
  ]);
  assert.deepEqual(rt.transcripts({ root: '/proj', session: '' }), []);
  assert.deepEqual(rt.transcripts({ root: '/proj', session: 'none' }), []);
  assert.equal(rt.transcripts({ root: '/elsewhere', session: 's1', transcriptsDir: path.dirname(path.dirname(sub)) }).length, 2);

  const line = (id, out) => `${JSON.stringify({ message: { id, model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: out } } })}\n`;
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, line('m1', 5) + line('m1', 50));
  const u = rt.usage({ transcript: file, seen: {} });
  assert.deepEqual(u, usageFromTranscript(fs.readFileSync(file, 'utf8'), {}));
  assert.equal(u.byModel['claude-opus-5-5'].outputTokens, 50);
  assert.equal(rt.usage({ transcript: path.join(dir, 'missing.jsonl') }), null);
  assert.equal(rt.usage(), null);
  assert.equal(budget.usageFromTranscript, usageFromTranscript, 'budget.mjs re-exports the adapter function');
});

test('claude adapter: agentsHealth is checkSession with the adapter env', (t) => {
  const dir = tmp(t);
  const env = { CLAUDE_CONFIG_DIR: path.join(dir, 'config') };
  const sub = path.join(projectTranscriptDir('/proj', env), 's1', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  const use = { type: 'assistant', timestamp: '2026-01-01T00:00:00Z', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'while true; do sleep 1; done' } }] } };
  fs.writeFileSync(path.join(sub, 'agent-aloop.jsonl'), `${JSON.stringify(use)}\n`);
  const now = Date.parse('2026-01-01T01:00:00Z');
  fs.utimesSync(path.join(sub, 'agent-aloop.jsonl'), now / 1000, now / 1000);
  const opts = { projectRoot: '/proj', session: 's1', now };
  const viaAdapter = claude.create(env).agentsHealth(opts);
  assert.deepEqual(viaAdapter, checkSession({ ...opts, env }));
  assert.deepEqual(viaAdapter.flagged.map((f) => [f.agentId, f.reasons]), [['aloop', ['idle', 'pollingLoop']]]);
});

test('agentProfileDirs: the active runtime\'s dir first, then the others', () => {
  const [claudeDir, neutralDir, opencodeDir] = ['.claude', '.brief2app', '.opencode'].map((d) => path.join('/r', d, 'agents'));
  assert.deepEqual(agentProfileDirs('/r', { CLAUDECODE: '1' }), [claudeDir, neutralDir, opencodeDir]);
  assert.deepEqual(agentProfileDirs('/r', { B2A_RUNTIME: 'neutral' }), [neutralDir, claudeDir, opencodeDir]);
  assert.deepEqual(agentProfileDirs('/r', { OPENCODE: '1' }), [opencodeDir, claudeDir, neutralDir]);
});

test('discover reads profiles written under either runtime; the active runtime\'s copy wins', (t) => {
  const dir = tmpProject(t);
  const profile = (desc) => `---\nname: data-engineer\ndescription: ${desc}\ntools: Read\nx-brief2app:\n  role: data-engineer\n  tier: delivery\n  goals: [g]\n  inputs: []\n  outputs: [{ artifact: task-result, schema: task-result.schema.json }]\n  budget: { maxTokens: 10000, maxUsd: 1 }\n---\nBuilds pipelines.\n`;
  write(path.join(dir, '.claude', 'agents', 'data-engineer.md'), profile('Claude copy.'));
  write(path.join(dir, '.brief2app', 'agents', 'data-engineer.md'), profile('Neutral copy.'));
  const home = path.join(dir, 'home');
  const asNeutral = discover({ projectRoot: dir, home, env: { B2A_RUNTIME: 'neutral' } });
  assert.equal(asNeutral.errors.length, 0, asNeutral.errors.join('\n'));
  assert.equal(asNeutral.profiles['data-engineer'].frontmatter.description, 'Neutral copy.');
  assert.equal(asNeutral.profiles['data-engineer'].origin, 'project');
  assert.ok(asNeutral.warnings.some((w) => w.includes(path.join('.claude', 'agents', 'data-engineer.md')) && /shadowed/.test(w)));
  assert.equal(discover({ projectRoot: dir, home }).profiles['data-engineer'].frontmatter.description, 'Claude copy.', 'tmpProject sets Claude Code env');
  fs.rmSync(path.join(dir, '.brief2app', 'agents'), { recursive: true });
  assert.equal(discover({ projectRoot: dir, home, env: { B2A_RUNTIME: 'neutral' } }).profiles['data-engineer'].frontmatter.description, 'Claude copy.', 'a Claude-written profile is found in a plain terminal');
});

// The CLI commands of the core work the same under both runtimes; only transcript features differ.
for (const id of ['claude-code', 'neutral', 'opencode']) {
  describe(`CLI under the ${id} runtime`, () => {
    test('init-run, next, step, gate, port, parallelism, agents-health and budget status', (t) => {
      const root = tmpProject(t);
      const env = { B2A_RUNTIME: id, CLAUDE_CONFIG_DIR: path.join(root, '.claude-config') };
      const b2a = (...a) => cli(root, a, env);
      const init = b2a('init-run', '--brief', path.join(FIX, 'brief.md'));
      assert.equal(init.code, 0, init.stderr);
      const { runId } = init.json;
      assert.equal(init.json.runDir, path.join(root, '.brief2app', 'runs', runId));
      assert.equal(b2a('next', runId).json.step, 'discovery');
      const step = b2a('step', runId, 'discovery', 'running');
      assert.equal(step.code, 0, step.stderr);
      assert.equal(step.json.status, 'running');
      const gate = b2a('gate', runId, 'G1');
      assert.deepEqual([gate.code, gate.json.gate, gate.json.ready], [1, 'G1', false], 'not ready: exit 1 with the errors');
      assert.ok(gate.json.errors.includes('requirements.json missing'));
      const port = b2a('port', runId, 'T1.ui');
      assert.equal(port.code, 0, port.stderr);
      assert.ok(Number.isInteger(port.json.port));
      const par = b2a('parallelism', runId, '--running', '1', '--sample-ms', '20');
      assert.equal(par.code, 0, par.stderr);
      const health = b2a('agents-health', runId);
      assert.equal(health.code, 0, health.stderr);
      if (id !== 'claude-code') assert.deepEqual(Object.keys(health.json), ['flagged', 'warning']);
      else assert.deepEqual([health.json.session, health.json.flagged], ['test-session', []]);
      assert.equal(b2a('budget', 'record', runId, '--role', 'developer', '--model', 'opus', '--in', '1000', '--out', '500').code, 0);
      const status = b2a('budget', 'status', runId);
      assert.equal(status.code, 0, status.stderr);
      assert.deepEqual([status.json.level, status.json.totals.inputTokens, status.json.totals.outputTokens], ['ok', 1000, 500]);
    });
  });
}

test('neutral CLI takes the project root from B2A_PROJECT_DIR and ignores CLAUDE_PROJECT_DIR', (t) => {
  const root = tmpProject(t);
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  const r = cli(elsewhere, ['init-run', '--brief', path.join(FIX, 'brief.md')], { B2A_RUNTIME: 'neutral', B2A_PROJECT_DIR: root, CLAUDE_PROJECT_DIR: elsewhere });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.json.runDir.startsWith(path.join(root, '.brief2app', 'runs')));
  assert.equal(fs.existsSync(path.join(elsewhere, '.brief2app')), false);
  const bad = cli(root, ['next', r.json.runId], { B2A_RUNTIME: 'nope' });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /B2A_RUNTIME must be one of/);
});
