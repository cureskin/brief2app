// Cost tracking behind a neutral interface, OTel env rendering (headers never printed), ledger tagging, the cost
// report and model tiers (ADR-026). No network: nothing here exports, it only renders env and reads run files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runtime } from '../lib/hosts/index.mjs';
import * as claude from '../lib/hosts/claude-code/adapter.mjs';
import * as neutral from '../lib/hosts/neutral/adapter.mjs';
import { otlpEnv, resourceAttributes, shellLines, headersEnvName, exportEnabled } from '../lib/core/cost/otlp.mjs';
import { SOURCES, selectSources, telemetryEnvFor, uses } from '../lib/core/cost/index.mjs';
import { buildReport, cacheReadShare, reportFile } from '../lib/core/cost/report.mjs';
import { DEFAULT_TIERS, MODEL_TIERS, resolveModel, modelTable } from '../lib/core/budget/models.mjs';
import { registryFile, startAgent, stopAgent, agentRuns, agentTask, historyFile } from '../lib/core/delivery/agents-registry.mjs';
import { recordExit, watch } from '../lib/core/delivery/pr-watch.mjs';
import { validate } from '../lib/util/validate.mjs';
import { writeJson, readJsonl } from '../lib/util/fsutil.mjs';
import { parseYamlSafe } from '../lib/core/config/resolve.mjs';
import { discover } from '../lib/core/profiles/catalog.mjs';
import * as budget from '../lib/core/budget/budget.mjs';
import * as st from '../lib/core/run/state.mjs';
import { budgetCheck as budgetDecide } from '../lib/hosts/claude-code/hook-shim.mjs';
import { ROOT, tmpProject, write } from './helpers.mjs';

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-cost-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// A stand-in for the OTLP headers value held in the named env var: it must never appear in any output.
const SENTINEL = 'sentinel-header-value';
const HEADER_VALUE = `Authorization=Bearer ${SENTINEL}`;
const TELEMETRY = {
  otlp: { endpoint: 'https://otlp.example.com', protocol: 'grpc', headersEnv: 'ACME_OTLP_HEADERS' },
  resourceAttributes: { team: 'platform eng', 'b2a.run': 'spoofed', region: 'ap-south-1' },
};
const TAGS = { run: '20261228-101010-abcdef', phase: 'P2', task: 'T2.api', role: 'releasebook-developer' };
const claudeRt = () => runtime({ B2A_RUNTIME: 'claude-code', ACME_OTLP_HEADERS: HEADER_VALUE });
const neutralRt = () => runtime({ B2A_RUNTIME: 'neutral' });

// ---------------------------------------------------------------- OTLP env

test('resource attributes: static org dimensions, then the four b2a tags, percent-encoded; b2a.* cannot be spoofed', () => {
  assert.equal(resourceAttributes(TAGS, TELEMETRY.resourceAttributes),
    'team=platform%20eng,region=ap-south-1,b2a.run=20261228-101010-abcdef,b2a.phase=P2,b2a.task=T2.api,b2a.role=releasebook-developer');
  assert.equal(resourceAttributes({ run: 'r1' }, { note: 'a,b=c;"d"\\' }), 'note=a%2Cb%3Dc%3B%22d%22%5C,b2a.run=r1');
  assert.equal(resourceAttributes({ run: 'r1', phase: '', task: null }), 'b2a.run=r1', 'empty tags are left out');
  assert.equal(resourceAttributes(), '');
  assert.throws(() => resourceAttributes({ task: 'free text with spaces' }), /task "free text with spaces" must be/);
  assert.throws(() => resourceAttributes({ role: 'a'.repeat(129) }), /role/);
});

test('otlpEnv: off without an endpoint; defaults to metrics and logs over http/protobuf; never holds the headers', () => {
  assert.deepEqual(otlpEnv(TAGS, {}), {});
  assert.deepEqual(otlpEnv(TAGS), {});
  assert.deepEqual(otlpEnv(TAGS, { otlp: {} }), {});
  assert.equal(exportEnabled(undefined), false);
  assert.deepEqual(otlpEnv({ run: 'r1' }, { otlp: { endpoint: 'http://localhost:4318' } }), {
    OTEL_METRICS_EXPORTER: 'otlp', OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318', OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
    OTEL_RESOURCE_ATTRIBUTES: 'b2a.run=r1',
  });
  const all = otlpEnv({}, { otlp: { endpoint: 'https://o' }, logToolDetails: true, exporters: { metrics: false, logs: false, traces: true } });
  assert.deepEqual([all.OTEL_METRICS_EXPORTER, all.OTEL_LOGS_EXPORTER, all.OTEL_TRACES_EXPORTER, all.OTEL_LOG_TOOL_DETAILS, all.OTEL_RESOURCE_ATTRIBUTES], ['none', 'none', 'otlp', '1', undefined]);
  const env = otlpEnv(TAGS, TELEMETRY);
  assert.equal(env.OTEL_EXPORTER_OTLP_HEADERS, undefined);
  assert.ok(!JSON.stringify(env).includes(SENTINEL));
  assert.equal(headersEnvName(TELEMETRY), 'ACME_OTLP_HEADERS');
  assert.equal(headersEnvName({ otlp: { endpoint: 'https://o' } }), null);
  assert.equal(headersEnvName({ otlp: { headersEnv: 'X' } }), null, 'no endpoint: no export, no headers');
});

test('shellLines: single-quoted values, and the headers line refers to the variable instead of printing it', () => {
  assert.deepEqual(shellLines({ A: "it's", B: 'x y' }, { headersEnv: 'ACME_OTLP_HEADERS' }), [
    "export A='it'\\''s'", "export B='x y'", 'export OTEL_EXPORTER_OTLP_HEADERS="$ACME_OTLP_HEADERS"',
  ]);
  assert.deepEqual(shellLines({}, { headersEnv: 'ACME_OTLP_HEADERS' }), [], 'telemetry off: nothing to export');
  assert.deepEqual(shellLines({ A: '1' }), ["export A='1'"]);
});

test('Claude adapter telemetryEnv: native OTel switch plus all four b2a attributes; the beta flag only for traces', () => {
  assert.deepEqual(claude.telemetryEnv(TAGS, {}), {});
  assert.deepEqual(claude.telemetryEnv(TAGS), {});
  const env = claudeRt().telemetryEnv(TAGS, { telemetry: TELEMETRY });
  assert.equal(env.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
  assert.equal(env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA, undefined);
  assert.deepEqual([env.OTEL_METRICS_EXPORTER, env.OTEL_LOGS_EXPORTER, env.OTEL_EXPORTER_OTLP_ENDPOINT, env.OTEL_EXPORTER_OTLP_PROTOCOL], ['otlp', 'otlp', 'https://otlp.example.com', 'grpc']);
  for (const k of ['b2a.run', 'b2a.phase', 'b2a.task', 'b2a.role']) assert.match(env.OTEL_RESOURCE_ATTRIBUTES, new RegExp(`${k.replace('.', '\\.')}=`), k);
  assert.ok(!JSON.stringify(env).includes(SENTINEL), 'the headers value is never in the env map');
  const traced = claude.telemetryEnv({ run: 'r' }, { telemetry: { ...TELEMETRY, exporters: { traces: true } } });
  assert.deepEqual([traced.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA, traced.OTEL_TRACES_EXPORTER], ['1', 'otlp']);
  assert.deepEqual(neutralRt().telemetryEnv(TAGS, { telemetry: TELEMETRY }), {}, 'neutral: no host telemetry');
});

// ---------------------------------------------------------------- sources

test('selectSources: auto is claude-otel (with an endpoint) plus claude-transcript under Claude Code, ledger-only elsewhere', () => {
  const ids = (sel) => sel.sources.map((s) => s.id);
  assert.deepEqual(ids(selectSources({ rt: claudeRt(), telemetry: TELEMETRY })), ['claude-otel', 'claude-transcript']);
  assert.deepEqual(ids(selectSources({ rt: claudeRt(), telemetry: {} })), ['claude-transcript']);
  assert.deepEqual(ids(selectSources({ rt: claudeRt() })), ['claude-transcript']);
  assert.deepEqual(ids(selectSources({ rt: neutralRt(), telemetry: TELEMETRY })), ['ledger-only']);
  assert.deepEqual(ids(selectSources({ rt: claudeRt(), telemetry: { source: 'ledger-only' } })), ['ledger-only']);
  assert.deepEqual(ids(selectSources({ rt: claudeRt(), telemetry: { ...TELEMETRY, source: 'claude-otel' } })), ['claude-otel']);
  assert.deepEqual(ids(selectSources({ rt: claudeRt(), telemetry: { source: 'claude-transcript' } })), ['claude-transcript']);
  assert.ok(uses(selectSources({ rt: claudeRt() }), 'claude-transcript'));

  const neutralOtel = selectSources({ rt: neutralRt(), telemetry: { ...TELEMETRY, source: 'claude-otel' } });
  assert.deepEqual(ids(neutralOtel), ['ledger-only']);
  assert.match(neutralOtel.notes[0], /cost source claude-otel needs the "otel" capability, which the neutral runtime does not have.*using ledger-only/);
  const neutralTr = selectSources({ rt: neutralRt(), telemetry: { source: 'claude-transcript' } });
  assert.match(neutralTr.notes[0], /"subagentTranscripts" capability/);
  const noEndpoint = selectSources({ rt: claudeRt(), telemetry: { source: 'claude-otel' } });
  assert.deepEqual(ids(noEndpoint), ['ledger-only']);
  assert.match(noEndpoint.notes[0], /needs telemetry\.otlp\.endpoint/);
  assert.throws(() => selectSources({ rt: claudeRt(), telemetry: { source: 'gateway' } }), /telemetry.source must be one of auto, claude-otel, claude-transcript, ledger-only/);
});

test('telemetryEnvFor: unsupported (empty env) without OTel export; empty and supported under Claude with telemetry off', () => {
  const n = telemetryEnvFor({ rt: neutralRt(), telemetry: TELEMETRY, tags: TAGS });
  assert.deepEqual([n.env, n.supported], [{}, false]);
  assert.match(n.reason, /telemetry export needs the "otel" capability/);
  assert.deepEqual(telemetryEnvFor({ rt: claudeRt(), tags: TAGS }), { env: {}, supported: true });
  const on = telemetryEnvFor({ rt: claudeRt(), telemetry: TELEMETRY, tags: TAGS });
  assert.equal(on.env.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
  assert.ok(!JSON.stringify(on).includes(SENTINEL));
  assert.deepEqual(telemetryEnvFor({ rt: claudeRt(), telemetry: { ...TELEMETRY, source: 'ledger-only' }, tags: TAGS }).env, {}, 'export only with an OTel source');
});

test('sources: OTel and ledger-only collect nothing (OTel is export only, never a budget input); tagEnv only from OTel', () => {
  for (const id of ['claude-otel', 'ledger-only']) assert.deepEqual(SOURCES[id].collect({ runDir: '/x' }), [], id);
  assert.deepEqual(SOURCES['ledger-only'].tagEnv(TAGS), {});
  assert.deepEqual(SOURCES['claude-transcript'].tagEnv(TAGS), {});
  assert.equal(SOURCES['ledger-only'].available(neutralRt()), true);
  assert.equal(SOURCES['claude-otel'].available(undefined, TELEMETRY), false);
  assert.equal(SOURCES['claude-transcript'].available(undefined), false);
  assert.deepEqual(SOURCES['claude-transcript'].collect({ rt: neutralRt(), transcript: '/t.jsonl' }), [], 'no transcripts in the neutral runtime');
  assert.deepEqual(SOURCES['claude-transcript'].collect(), []);
});

const line = (id, model, usage) => `${JSON.stringify({ message: { id, model, usage } })}\n`;

test('claude-transcript collect: one entry per model with its seen checkpoint, tagged with runtime, phase, agent and task', async (t) => {
  const dir = tmp(t);
  const tr = write(path.join(dir, 'agent.jsonl'), line('m1', 'claude-sonnet-5-5', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90 }) + line('m2', 'claude-haiku-5-5', { input_tokens: 1, output_tokens: 1 }));
  await startAgent(registryFile(dir), { agentId: 'a1', taskId: 'T1.api', role: 'api-developer', phase: 'P1' });
  const rt = claudeRt();
  const items = SOURCES['claude-transcript'].collect({ rt, runDir: dir, transcript: tr, seen: {}, role: 'api-developer', phase: 'P1', agentId: 'a1' });
  assert.deepEqual(items.map((i) => i.entry), [
    { role: 'api-developer', model: 'claude-sonnet-5-5', inputTokens: 10, outputTokens: 5, cacheReadTokens: 90, cacheWriteTokens: 0, runtime: 'claude-code', phase: 'P1', agentId: 'a1', taskId: 'T1.api' },
    { role: 'api-developer', model: 'claude-haiku-5-5', inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, runtime: 'claude-code', phase: 'P1', agentId: 'a1', taskId: 'T1.api' },
  ]);
  assert.deepEqual(Object.keys(items[0].seen), ['m1']);
  await stopAgent(registryFile(dir), 'a1');
  const after = SOURCES['claude-transcript'].collect({ rt, runDir: dir, transcript: tr, seen: {}, role: 'x', agentId: 'a1' });
  assert.equal(after[0].entry.taskId, 'T1.api', 'a stopped agent is still found in the history');
  const orch = SOURCES['claude-transcript'].collect({ rt, runDir: dir, transcript: tr, seen: { ...items[0].seen, ...items[1].seen }, role: 'orchestrator' });
  assert.deepEqual(orch, [], 'counted ids are not collected again');
  write(registryFile(dir), '[]');
  const broken = SOURCES['claude-transcript'].collect({ rt, runDir: dir, transcript: tr, seen: {}, role: 'x', agentId: 'a1' });
  assert.equal(broken[0].entry.taskId, undefined, 'a malformed registry attributes nothing instead of failing the hook');
});

test('budget hook: same totals as the transcript sum, entries tagged with task and runtime; telemetry.source can turn transcripts off', async (t) => {
  const root = tmpProject(t);
  const { dir } = st.createRun(root, { runId: '20261228-100000-abcdef' });
  const cfg = (telemetry) => writeJson(path.join(dir, 'effective-config.json'), { config: { telemetry }, provenance: {}, sources: [], conflicts: [], warnings: [], resolvedAt: new Date().toISOString() });
  cfg({ source: 'auto' });
  st.saveState(dir, { ...st.loadState(dir), stage: 'build', currentPhase: 'P1' });
  await startAgent(registryFile(dir), { agentId: 'a42', taskId: 'T1.ui', role: 'brief2app:delivery:developer', phase: 'P1' });
  const tr = write(path.join(root, 'agent.jsonl'), line('m1', 'claude-opus-5-5', { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 5000, cache_creation_input_tokens: 100 }) + line('m2', 'claude-sonnet-5-5', { input_tokens: 300, output_tokens: 30 }));
  const ev = { hook_event_name: 'SubagentStop', agent_type: 'brief2app:delivery:developer', agent_id: 'a42', agent_transcript_path: tr, cwd: root };
  budgetDecide(ev, { env: { ...process.env, B2A_RUNTIME: 'neutral' } });
  budgetDecide(ev);
  const ledger = readJsonl(budget.ledgerPath(dir));
  assert.equal(ledger.length, 2, 'recorded once even when the env names another runtime: hooks are Claude Code');
  assert.deepEqual(ledger.map((e) => [e.role, e.taskId, e.agentId, e.phase, e.runtime]), [['developer', 'T1.ui', 'a42', 'P1', 'claude-code'], ['developer', 'T1.ui', 'a42', 'P1', 'claude-code']]);
  const want = budget.estimateUsd('claude-opus-5-5', 1000, 200, { cacheReadTokens: 5000, cacheWriteTokens: 100 }) + budget.estimateUsd('claude-sonnet-5-5', 300, 30);
  const totals = budget.totals(dir);
  assert.ok(Math.abs(totals.usd - want) < 1e-12);
  assert.deepEqual([totals.inputTokens, totals.outputTokens], [1300, 230]);

  cfg({ source: 'ledger-only' });
  fs.appendFileSync(tr, line('m3', 'claude-opus-5-5', { input_tokens: 1, output_tokens: 1 }));
  budgetDecide(ev);
  assert.equal(readJsonl(budget.ledgerPath(dir)).length, 2, 'ledger-only: only `budget record` adds entries');
});

// ---------------------------------------------------------------- registry history

test('agents history: every start and stop is appended; agentTask reads the registry, then the latest start', async (t) => {
  const dir = tmp(t);
  const file = registryFile(dir);
  assert.deepEqual(agentRuns(file), []);
  assert.equal(agentTask(file, 'a1'), null);
  assert.equal(agentTask(file, undefined), null);
  await startAgent(file, { agentId: 'a1', taskId: 'T1', role: 'developer', lane: 'api', phase: 'P1' });
  await stopAgent(file, 'a1');
  await startAgent(file, { agentId: 'a1', taskId: 'T1b', role: 'developer' });
  assert.deepEqual(agentTask(file, 'a1'), { taskId: 'T1b', role: 'developer', phase: null, lane: null });
  await stopAgent(file, 'a1');
  assert.deepEqual(agentTask(file, 'a1'), { taskId: 'T1b', role: 'developer', phase: null, lane: null });
  fs.appendFileSync(historyFile(file), '{"event":"start","agentId":"a2"\n\n{"event":"stop","agentId":"a9"}\n');
  const events = fs.readFileSync(historyFile(file), 'utf8').split('\n').filter(Boolean);
  assert.equal(events.length, 6);
  assert.deepEqual(agentRuns(file).map((e) => e.taskId), ['T1', 'T1b'], 'a torn line is skipped, stops are not runs');
  assert.equal(path.basename(historyFile(file)), 'agents-log.jsonl');
});

// ---------------------------------------------------------------- report

async function fixtureRun(t) {
  const dir = tmp(t);
  const file = registryFile(dir);
  await startAgent(file, { agentId: 'a-api', taskId: 'T1.api', role: 'releasebook-developer', phase: 'P1' }, { now: () => Date.parse('2026-12-28T10:00:00Z') });
  await stopAgent(file, 'a-api');
  await startAgent(file, { agentId: 'a-ui', taskId: 'T1.ui', role: 'brief2app:delivery:developer' });
  await startAgent(file, { agentId: 'a-qa', taskId: 'T1.qa', role: 'qa', phase: 'P1' });
  const rec = (e) => budget.record(dir, { inputTokens: 0, outputTokens: 0, ...e });
  rec({ role: 'orchestrator', model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 100, cacheReadTokens: 9000, usd: 1, phase: 'P1' });
  rec({ role: 'releasebook-developer', model: 'claude-sonnet-5-5', inputTokens: 500, outputTokens: 50, usd: 2, agentId: 'a-api' });
  rec({ role: 'developer', model: 'claude-sonnet-5-5', inputTokens: 100, outputTokens: 10, usd: 0.5, agentId: 'a-ui', taskId: 'T1.ui', phase: 'P1' });
  rec({ role: 'developer', model: 'claude-sonnet-5-5', inputTokens: 100, outputTokens: 10, usd: 0.25, taskId: 'T1.ui', phase: 'P1' });
  rec({ role: 'architect', model: 'claude-opus-5-5', inputTokens: 10, outputTokens: 1, usd: 0.75, agentId: 'a-unknown', phase: 'architecture' });
  writeJson(path.join(dir, 'artifacts', 'pr-tracker.json'), { prs: {
    'acme/api#10': { taskId: 'T1.api', state: 'merged' },
    'acme/ui#20': { taskId: 'T1.ui', state: 'open', mergedAt: '2026-12-28T12:00:00Z' },
    'acme/ui#21': { taskId: 'T1.ui', state: 'closed' },
    'acme/ui#22': { state: 'open' },
    'not-a-key': { taskId: 'x', state: 'merged' },
    'acme/ui#23': null,
  } });
  const watchState = path.join(dir, 'artifacts', 'pr-watch-state.json');
  recordExit(watchState, 'changed', () => Date.parse('2026-12-28T11:00:00Z'));
  recordExit(watchState, 'changed');
  recordExit(watchState, 'actionable-at-start');
  recordExit(watchState, 'timeout', () => Date.parse('2026-12-28T13:00:00Z'));
  return dir;
}

const round4 = (n) => Math.round(n * 1e4) / 1e4;

test('cost report: by role, phase, task and model; in-process subagent spend joined to tasks by agentId; cost per merged PR', async (t) => {
  const dir = await fixtureRun(t);
  const r = buildReport({ runDir: dir, runId: 'R1', runtime: 'claude-code', sources: ['claude-transcript'], budget: { level: 'ok', messages: [], totals: {} }, now: () => Date.parse('2026-12-28T14:00:00Z') });
  const { valid, errors } = validate('cost-report.schema.json', r);
  assert.ok(valid, errors.join('; '));
  assert.equal(r.generatedAt, '2026-12-28T14:00:00.000Z');
  assert.equal(r.totals.usd, 4.5);
  assert.deepEqual(Object.keys(r.byRole), ['architect', 'developer', 'orchestrator', 'releasebook-developer']);
  assert.equal(r.byRole.developer.usd, 0.75);
  assert.deepEqual(Object.fromEntries(Object.entries(r.byTask).map(([k, v]) => [k, v.usd])), { 'T1.api': 2, 'T1.ui': 0.75 });
  assert.deepEqual(Object.fromEntries(Object.entries(r.byPhase).map(([k, v]) => [k, v.usd])), { P1: 3.75, architecture: 0.75 }, 'the api spend takes the phase of its agent');
  assert.deepEqual(Object.keys(r.byModel), ['claude-opus-5-5', 'claude-sonnet-5-5']);
  assert.equal(r.unattributed.usd, 1.75);
  assert.deepEqual(r.attribution, { ledger: 2, agentId: 1, none: 2 });
  assert.equal(r.totals.cacheReadShare, round4(9000 / (1710 + 9000)));
  assert.equal(r.byModel['claude-sonnet-5-5'].cacheReadShare, 0);
  assert.deepEqual(r.prs.byPr, [
    { pr: 'acme/api#10', taskId: 'T1.api', state: 'merged', usd: 2 },
    { pr: 'acme/ui#20', taskId: 'T1.ui', state: 'merged', usd: 0.375 },
    { pr: 'acme/ui#21', taskId: 'T1.ui', state: 'closed', usd: 0.375 },
    { pr: 'acme/ui#22', taskId: null, state: 'open', usd: 0 },
  ]);
  assert.deepEqual([r.prs.merged, r.prs.open, r.prs.closed, r.prs.runUsdPerMergedPr, r.prs.taskUsdPerMergedPr], [2, 1, 1, 2.25, 1.1875]);
  assert.deepEqual(r.watcher, { wakes: 4, byReason: { changed: 2, stalled: 0, idle: 0, timeout: 1, actionableAtStart: 1 }, lastAt: '2026-12-28T13:00:00.000Z' });
  assert.deepEqual(r.agentRuns, { source: 'agents-log', total: 3, byRole: { developer: 1, qa: 1, 'releasebook-developer': 1 } });
  assert.deepEqual(r.budget, { level: 'ok', messages: [] });
  assert.equal(reportFile(dir), path.join(dir, 'artifacts', 'cost-report.json'));
});

test('cost report on an empty run: zeros and nulls, schema-valid; without a history agent runs come from the ledger', (t) => {
  const dir = tmp(t);
  const empty = buildReport({ runDir: dir, runId: 'R0' });
  assert.ok(validate('cost-report.schema.json', empty).valid);
  assert.deepEqual([empty.totals.usd, empty.totals.cacheReadShare, empty.prs.runUsdPerMergedPr, empty.watcher, empty.budget, empty.runtime], [0, null, null, null, null, null]);
  assert.equal(cacheReadShare({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), null);
  budget.record(dir, { role: 'brief2app:review:qa', model: 'haiku', inputTokens: 1, outputTokens: 1, agentId: 'q1' });
  budget.record(dir, { role: 'qa', model: 'haiku', inputTokens: 1, outputTokens: 1, agentId: 'q2' });
  budget.record(dir, { role: 'qa', model: 'haiku', inputTokens: 1, outputTokens: 1, agentId: 'q2' });
  write(registryFile(dir), '{"agents":[]}');
  writeJson(path.join(dir, 'artifacts', 'pr-tracker.json'), { 'acme/api#1': { state: 'open' } });
  writeJson(path.join(dir, 'artifacts', 'pr-watch-state.json'), { exits: { idle: 'x' } });
  const r = buildReport({ runDir: dir, runId: 'R0' });
  assert.ok(validate('cost-report.schema.json', r).valid, validate('cost-report.schema.json', r).errors.join());
  assert.deepEqual(r.agentRuns, { source: 'ledger', total: 2, byRole: { qa: 2 } });
  assert.deepEqual([r.prs.open, r.watcher.wakes, r.watcher.lastAt], [1, 0, null]);
});

test('recordExit counts exits by reason and never throws; watch() records its idle exit', async (t) => {
  const dir = tmp(t);
  const f = path.join(dir, 'artifacts', 'pr-watch-state.json');
  writeJson(f, { prs: { keep: 1 } });
  recordExit(f, 'idle', () => 0);
  recordExit(f, 'idle', () => 1000);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { prs: { keep: 1 }, exits: { idle: 2, lastAt: '1970-01-01T00:00:01.000Z' } });
  recordExit(path.join(dir, 'nofile\0', 'x.json'), 'idle');
  const run = tmp(t);
  const r = await watch({ runDir: run, gh: async () => { throw new Error('no gh in tests'); }, sleep: async () => {}, intervalSec: 1 });
  assert.deepEqual(r, { code: 0, result: { changed: [], idle: true } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(run, 'artifacts', 'pr-watch-state.json'), 'utf8')).exits.idle, 1);
});

// ---------------------------------------------------------------- budget left

test('budget.remaining: null without limits; the smaller of run and phase left; never negative', (t) => {
  const dir = tmp(t);
  assert.equal(budget.remaining(dir), null);
  budget.record(dir, { role: 'developer', model: 'x', inputTokens: 0, outputTokens: 0, usd: 3, phase: 'P1' });
  budget.record(dir, { role: 'developer', model: 'x', inputTokens: 0, outputTokens: 0, usd: 1, phase: 'P2' });
  assert.equal(budget.remaining(dir, { budgets: { perRunUsdMax: 10 } }), 6);
  assert.equal(budget.remaining(dir, { budgets: { perRunUsdMax: 10, perPhaseUsdMax: 4 }, phase: 'P1' }), 1);
  assert.equal(budget.remaining(dir, { budgets: { perPhaseUsdMax: 4 }, phase: 'P3' }), 4);
  assert.equal(budget.remaining(dir, { budgets: { perPhaseUsdMax: 4 } }), null, 'a phase limit needs a phase');
  assert.equal(budget.remaining(dir, { budgets: { perRunUsdMax: 2 } }), 0);
  assert.equal(budget.remaining(dir, { budgets: { perRunUsdMax: 2 }, overrides: { perRunUsdMax: 20 } }), 16);
});

// ---------------------------------------------------------------- tiers

const profile = (model, modelTier) => ({ frontmatter: { model }, x: modelTier ? { modelTier } : {} });

test('resolveModel: agents.models, then agents.tiers for the modelTier, then the profile model, then sonnet', () => {
  const profiles = { dm: profile('sonnet', 'status'), dev: profile('opus', 'build'), old: profile('opus'), fm: { frontmatter: { model: 'haiku', 'x-brief2app': { modelTier: 'planning' } } } };
  assert.deepEqual(resolveModel('dm', { profiles }), { role: 'dm', modelTier: 'status', model: 'haiku', source: 'agents.tiers' });
  assert.equal(resolveModel('dm', { profiles, tiers: { status: 'sonnet' } }).model, 'sonnet', 'the org can move status to sonnet');
  assert.deepEqual(resolveModel('dm', { profiles, models: { dm: 'opus' } }), { role: 'dm', modelTier: 'status', model: 'opus', source: 'agents.models' });
  assert.equal(resolveModel('dev', { profiles }).model, 'sonnet', 'the tier wins over the frontmatter model');
  assert.deepEqual(resolveModel('old', { profiles }), { role: 'old', modelTier: null, model: 'opus', source: 'profile' });
  assert.equal(resolveModel('fm', { profiles }).model, 'opus', 'modelTier read from raw frontmatter too');
  assert.deepEqual(resolveModel('ghost'), { role: 'ghost', modelTier: null, model: 'sonnet', source: 'fallback' });
  assert.deepEqual(resolveModel('dm', { profiles, tiers: { status: 'gpt-x' }, accept: claude.acceptsModel }), { role: 'dm', modelTier: 'status', model: 'sonnet', source: 'profile' }, 'Claude skips a model it does not know');
  assert.deepEqual(MODEL_TIERS, ['planning', 'build', 'review', 'status']);
});

test('modelFor per runtime: neutral takes any model name, Claude only its own; detail gives the source', () => {
  const profiles = { dm: profile('haiku', 'status') };
  const tiers = { status: 'local-llm' };
  assert.equal(neutralRt().modelFor('dm', { profiles, tiers }), 'local-llm');
  assert.equal(claudeRt().modelFor('dm', { profiles, tiers }), 'haiku');
  assert.equal(claudeRt().modelFor('dm', { profiles, tiers: { status: 'claude-haiku-5-5[1m]' } }), 'claude-haiku-5-5[1m]');
  assert.deepEqual(claudeRt().modelFor('dm', { profiles, detail: true }), { role: 'dm', modelTier: 'status', model: 'haiku', source: 'agents.tiers' });
  assert.deepEqual(modelTable({ profiles, models: { extra: 'opus' }, modelFor: neutral.modelFor }).map((r) => [r.role, r.model]), [['dm', 'haiku'], ['extra', 'opus']]);
});

test('headless launch flags: Claude passes the model and the spend left; the neutral runtime has none', () => {
  assert.deepEqual(claude.headlessArgs({ model: 'sonnet', maxBudgetUsd: 1.234 }), ['--model', 'sonnet', '--max-budget-usd', '1.23']);
  assert.deepEqual(claude.headlessArgs({ model: 'sonnet' }), ['--model', 'sonnet']);
  assert.deepEqual(claude.headlessArgs({ model: 'inherit', maxBudgetUsd: 0 }), ['--max-budget-usd', '0.00']);
  assert.deepEqual(claude.headlessArgs({ model: 'gpt-x', maxBudgetUsd: Number.NaN }), []);
  assert.deepEqual(claude.headlessArgs(), []);
  assert.equal(neutralRt().headlessArgs({ model: 'sonnet' }), null);
  assert.deepEqual(claudeRt().headlessArgs({ model: 'opus' }), ['--model', 'opus']);
});

test('built-in tiers equal the defaults file; every plugin profile has a modelTier whose model is its frontmatter model', (t) => {
  const defaults = parseYamlSafe(fs.readFileSync(path.join(ROOT, 'defaults', 'org-config.default.yaml'), 'utf8'), 'defaults');
  assert.deepEqual(defaults.agents.tiers, { ...DEFAULT_TIERS });
  assert.equal(defaults.telemetry.source, 'auto');
  assert.equal(defaults.telemetry.otlp, undefined, 'no org endpoint in the plugin defaults: export is off');
  const { profiles } = discover({ projectRoot: tmp(t), includeUser: false });
  const builtIn = Object.values(profiles).filter((p) => p.file.startsWith(path.join(ROOT, 'agents')));
  assert.ok(builtIn.length >= 20);
  for (const p of builtIn) {
    assert.ok(MODEL_TIERS.includes(p.x.modelTier), `${p.name} has a modelTier`);
    assert.equal(p.frontmatter.model, DEFAULT_TIERS[p.x.modelTier], p.name);
  }
  assert.equal(profiles['delivery-manager'].x.modelTier, 'status');
  for (const r of ['architect', 'tech-lead', 'technical-program-manager', 'product-manager']) assert.equal(profiles[r].x.modelTier, 'planning', r);
  for (const r of ['developer', 'integrator', 'qa', 'skeptic', 'retro']) assert.equal(profiles[r].x.modelTier, 'build', r);
  // Human decision 2026-12-28: the reviewers stay on opus (review tier).
  for (const r of ['code-reviewer', 'security-reviewer', 'ux-reviewer', 'compliance-reviewer']) {
    assert.deepEqual([profiles[r].x.modelTier, profiles[r].frontmatter.model], ['review', 'opus'], r);
  }
});
