// CLI: telemetry env, cost report, models and the tagged budget record (ADR-026). No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpProject, cli, write, FIX, ROOT } from './helpers.mjs';
import { validate } from '../lib/util/validate.mjs';
import { writeJson } from '../lib/util/fsutil.mjs';

const SENTINEL = 'sentinel-header-value';
const ORG = [
  'schemaVersion: 1',
  'telemetry:',
  '  otlp: { endpoint: https://otlp.example.com, protocol: http/protobuf, headersEnv: ACME_OTLP_HEADERS }',
  '  resourceAttributes: { team: platform }',
  'agents:',
  '  models: { qa: opus }',
  'budgets: { perRunUsdMax: 50, perPhaseUsdMax: 10 }',
  '',
].join('\n');

function start(t, org) {
  const root = tmpProject(t);
  if (org) write(path.join(root, '.brief2app/org-config.yaml'), org);
  const r = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(r.code, 0, r.stderr);
  return { root, runId: r.json.runId, runDir: r.json.runDir };
}

test('cli telemetry env: OTel keys with all four b2a attributes under Claude Code; the headers value is never printed', (t) => {
  const { root, runId } = start(t, ORG);
  const env = { ACME_OTLP_HEADERS: `Authorization=Bearer ${SENTINEL}` };
  const args = ['telemetry', 'env', runId, '--phase', 'P1', '--task', 'T1.api', '--role', 'releasebook-developer'];
  const json = cli(root, args, env);
  assert.equal(json.code, 0, json.stderr);
  assert.equal(json.json.CLAUDE_CODE_ENABLE_TELEMETRY, '1');
  assert.equal(json.json.OTEL_EXPORTER_OTLP_ENDPOINT, 'https://otlp.example.com');
  assert.equal(json.json.OTEL_RESOURCE_ATTRIBUTES, `team=platform,b2a.run=${runId},b2a.phase=P1,b2a.task=T1.api,b2a.role=releasebook-developer`);
  assert.equal(json.json.OTEL_EXPORTER_OTLP_HEADERS, undefined);
  assert.match(json.stderr, /OTEL_EXPORTER_OTLP_HEADERS from \$ACME_OTLP_HEADERS at launch \(not printed\)/);
  const shell = cli(root, [...args, '--shell'], env);
  assert.equal(shell.code, 0, shell.stderr);
  assert.match(shell.stdout, /^export CLAUDE_CODE_ENABLE_TELEMETRY='1'$/m);
  assert.match(shell.stdout, /^export OTEL_EXPORTER_OTLP_HEADERS="\$ACME_OTLP_HEADERS"$/m);
  for (const r of [json, shell]) assert.ok(!(r.stdout + r.stderr).includes(SENTINEL), 'no header value in any output');
  const unset = cli(root, ['telemetry', 'env', runId], { ACME_OTLP_HEADERS: '' });
  assert.match(unset.stderr, /ACME_OTLP_HEADERS is not set/);
  assert.equal(unset.json.OTEL_RESOURCE_ATTRIBUTES, `team=platform,b2a.run=${runId}`, 'session-wide: the run tag only');
  const neutral = cli(root, args, { ...env, B2A_RUNTIME: 'neutral' });
  assert.equal(neutral.code, 0, neutral.stderr);
  assert.deepEqual(neutral.json, {});
  assert.match(neutral.stderr, /unsupported: telemetry export needs the "otel" capability/);
  const neutralShell = cli(root, [...args, '--shell'], { B2A_RUNTIME: 'neutral' });
  assert.equal(neutralShell.stdout, '');
  assert.equal(cli(root, ['telemetry', 'env', runId, '--task', 'bad task']).code, 1);
  assert.equal(cli(root, ['telemetry', 'show', runId]).code, 64);
});

test('cli telemetry env: {} with telemetry unset (export off), and the run behaves as today', (t) => {
  const { root, runId } = start(t);
  const r = cli(root, ['telemetry', 'env', runId, '--phase', 'P1', '--task', 'T1', '--role', 'developer']);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.json, {});
  assert.equal(r.stderr, '');
  assert.equal(cli(root, ['telemetry', 'env', runId, '--shell']).stdout, '');
  assert.equal(cli(root, ['budget', 'status', runId]).json.level, 'ok');
});

test('cli models: delivery manager on the status tier (haiku) by default; agents.models wins; headless flags with the spend left', (t) => {
  const { root, runId, runDir } = start(t, ORG);
  const r = cli(root, ['models', runId]);
  assert.equal(r.code, 0, r.stderr);
  const by = Object.fromEntries(r.json.models.map((m) => [m.role, m]));
  assert.deepEqual(by['delivery-manager'], { role: 'delivery-manager', modelTier: 'status', model: 'haiku', source: 'agents.tiers' });
  assert.deepEqual([by.architect.model, by.developer.model, by['code-reviewer'].model, by.qa.modelTier], ['opus', 'sonnet', 'opus', 'build']);
  assert.deepEqual([by.qa.model, by.qa.source], ['opus', 'agents.models'], 'the org override wins over the tier');
  assert.deepEqual(r.json.tiers, { planning: 'opus', build: 'sonnet', review: 'opus', status: 'haiku' });
  assert.equal(r.json.runtime, 'claude-code');
  assert.ok(r.json.models.every((m) => m.modelTier), 'every plugin profile has a tier');

  cli(root, ['budget', 'record', runId, '--role', 'developer', '--model', 'sonnet', '--in', '0', '--out', '0', '--usd', '7.5', '--phase', 'P1']);
  const dev = cli(root, ['models', runId, '--role', 'developer', '--phase', 'P1']);
  assert.equal(dev.code, 0, dev.stderr);
  assert.deepEqual([dev.json.model, dev.json.maxBudgetUsd, dev.json.headlessArgs], ['sonnet', 2.5, ['--model', 'sonnet', '--max-budget-usd', '2.50']]);
  const ghost = cli(root, ['models', runId, '--role', 'ghost'], { B2A_RUNTIME: 'neutral' });
  assert.deepEqual([ghost.json.model, ghost.json.source, ghost.json.maxBudgetUsd], ['sonnet', 'fallback', 42.5]);
  assert.deepEqual(ghost.json.headlessArgs.supported, false);
  assert.ok(fs.existsSync(runDir));
});

test('cli budget record tags task, agent, cache tokens and runtime; cost report writes a schema-valid cost-report.json', (t) => {
  const { root, runId, runDir } = start(t);
  const rec = cli(root, ['budget', 'record', runId, '--role', 'releasebook-developer', '--model', 'sonnet', '--in', '100', '--out', '10', '--cache-read', '900', '--cache-write', '5', '--task', 'T1.api', '--agent-id', 'a1', '--phase', 'P1'], { B2A_RUNTIME: 'neutral' });
  assert.equal(rec.code, 0, rec.stderr);
  assert.deepEqual([rec.json.taskId, rec.json.agentId, rec.json.cacheReadTokens, rec.json.cacheWriteTokens, rec.json.runtime], ['T1.api', 'a1', 900, 5, 'neutral']);
  assert.ok(rec.json.usd > 0);
  assert.equal(cli(root, ['agents', 'start', runId, 'T1.ui', '--agent-id', 'a2', '--role', 'brief2app:delivery:developer', '--phase', 'P1']).code, 0);
  cli(root, ['budget', 'record', runId, '--role', 'developer', '--model', 'sonnet', '--in', '10', '--out', '1', '--agent-id', 'a2', '--usd', '0.5']);
  assert.equal(cli(root, ['agents', 'stop', runId, '--agent-id', 'a2']).code, 0);
  writeJson(path.join(runDir, 'artifacts', 'pr-tracker.json'), { prs: { 'acme/api#1': { taskId: 'T1.api', state: 'merged' }, 'acme/ui#2': { taskId: 'T1.ui', state: 'merged' } } });

  const r = cli(root, ['cost', 'report', runId], { B2A_RUNTIME: 'neutral' });
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(fs.readFileSync(path.join(runDir, 'artifacts', 'cost-report.json'), 'utf8'));
  assert.ok(validate('cost-report.schema.json', report).valid);
  assert.equal(r.json.file, path.join(runDir, 'artifacts', 'cost-report.json'));
  assert.deepEqual([report.runtime, report.sources], ['neutral', ['ledger-only']]);
  assert.deepEqual(report.attribution, { ledger: 1, agentId: 1, none: 0 });
  assert.deepEqual(Object.keys(report.byTask), ['T1.api', 'T1.ui']);
  assert.equal(report.byTask['T1.ui'].usd, 0.5);
  assert.equal(report.prs.merged, 2);
  assert.equal(r.json.prs.merged, 2);
  assert.deepEqual(report.agentRuns, { source: 'agents-log', total: 1, byRole: { developer: 1 } });
  assert.equal(cli(root, ['cost', 'show', runId]).code, 64);
  const claudeReport = cli(root, ['cost', 'report', runId]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runDir, 'artifacts', 'cost-report.json'), 'utf8')).sources, ['claude-transcript']);
  assert.deepEqual(claudeReport.json.notes, []);
});

test('org config: telemetry keeps secrets and b2a.* out; an unknown source is a config error', (t) => {
  const root = tmpProject(t);
  const check = (yaml) => cli(root, ['config', 'validate', write(path.join(root, 'org.yaml'), `schemaVersion: 1\n${yaml}\n`)]);
  assert.equal(check('telemetry: { otlp: { endpoint: "https://otlp.example.com", headersEnv: ACME_OTLP_HEADERS } }').code, 0);
  for (const bad of [
    'telemetry: { otlp: { endpoint: "https://user:pw@otlp.example.com" } }',
    'telemetry: { otlp: { endpoint: "https://otlp.example.com", headers: "Authorization=x" } }',
    'telemetry: { otlp: { endpoint: "https://otlp.example.com", headersEnv: "Bearer abc" } }',
    'telemetry: { resourceAttributes: { b2a.task: x } }',
    'telemetry: { source: gateway }',
    'agents: { tiers: { fast: haiku } }',
  ]) assert.equal(check(bad).code, 1, bad);
});

test('bin/brief2app-opencode.mjs pins the opencode host for the whole command, whatever the shell says', (t) => {
  const { root, runId } = start(t);
  const run = (entry) => JSON.parse(spawnSync(process.execPath, [path.join(ROOT, 'bin', entry), 'models', runId], { cwd: root, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: root, CLAUDECODE: '1', B2A_RUNTIME: '' } }).stdout);
  assert.equal(run('brief2app.mjs').runtime, 'claude-code');
  assert.equal(run('brief2app-opencode.mjs').runtime, 'opencode');
});
