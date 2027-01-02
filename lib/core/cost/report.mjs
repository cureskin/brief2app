// `brief2app cost report <run>` (ADR-026): R/artifacts/cost-report.json, built only from run files, so it is the
// same under every runtime: the ledger (ledger.jsonl), the running-agents registry and its history
// (agents-running.json, agents-log.jsonl), the PR tracker (pr-tracker.json) and the watcher state
// (pr-watch-state.json). Spend of in-process subagents, which share the session's OTel tags, is attributed to tasks
// by joining the ledger's agentId with the registry. Schema: schemas/cost-report.schema.json (read by the retro).
import path from 'node:path';
import { readJsonIfExists, readJsonl } from '../../util/fsutil.mjs';
import { ledgerPath } from '../budget/budget.mjs';
import { agentRuns, agentTask, readRegistry, registryFile } from '../delivery/agents-registry.mjs';

export const SCHEMA_VERSION = 1;
export const reportFile = (runDir) => path.join(runDir, 'artifacts', 'cost-report.json');

const TOKENS = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'];
const PR_KEY = /^[^\s#]+#\d+$/;
const round = (n, d = 6) => Math.round(n * 10 ** d) / 10 ** d;
const bucket = () => ({ usd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, entries: 0 });

function add(b, e) {
  b.usd += e.usd || 0;
  for (const k of TOKENS) b[k] += e[k] || 0;
  b.entries += 1;
}

/** Share of input-side tokens read from the cache: cacheRead / (input + cacheRead + cacheWrite), or null. */
export function cacheReadShare(b) {
  const all = b.inputTokens + b.cacheReadTokens + b.cacheWriteTokens;
  return all ? round(b.cacheReadTokens / all, 4) : null;
}

const finish = (b) => ({ ...b, usd: round(b.usd), cacheReadShare: cacheReadShare(b) });
const finishAll = (m) => Object.fromEntries(Object.keys(m).sort().map((k) => [k, finish(m[k])]));

/** Plugin-qualified agent types (`brief2app:delivery:integrator`) count under the role name, as in the ledger. */
const roleName = (r) => String(r ?? 'unknown').split(':').pop();

function trackerPrs(tracker) {
  if (!tracker || typeof tracker !== 'object') return [];
  const prs = tracker.prs && typeof tracker.prs === 'object' ? tracker.prs : tracker;
  return Object.entries(prs).filter(([k, e]) => PR_KEY.test(k) && e && typeof e === 'object').map(([pr, e]) => ({
    pr,
    taskId: typeof e.taskId === 'string' ? e.taskId : null,
    state: String(e.state ?? '').toLowerCase() === 'merged' || e.mergedAt ? 'merged' : String(e.state ?? '').toLowerCase() === 'closed' ? 'closed' : 'open',
  }));
}

function watcherOf(state) {
  const exits = state?.exits;
  if (!exits || typeof exits !== 'object') return null;
  const byReason = Object.fromEntries(['changed', 'stalled', 'idle', 'timeout'].map((k) => [k, Number(exits[k]) || 0]));
  byReason.actionableAtStart = Number(exits['actionable-at-start']) || 0;
  return { wakes: Object.values(byReason).reduce((a, b) => a + b, 0), byReason, lastAt: exits.lastAt ?? null };
}

/**
 * Build the report object (does not write it). `budget` is the `budget.check` result to embed, `sources` the
 * selected cost source ids, `runtime` the runtime id. Deterministic for the same files and `now`.
 */
export function buildReport({ runDir, runId, runtime = null, sources = [], budget = null, now = Date.now } = {}) {
  const ledger = readJsonl(ledgerPath(runDir));
  const regFile = registryFile(runDir);
  let registry = { agents: {} };
  try { registry = readRegistry(regFile); } catch { /* a malformed registry attributes nothing */ }
  const runs = agentRuns(regFile);

  const totals = bucket();
  const byRole = {};
  const byPhase = {};
  const byTask = {};
  const byModel = {};
  const unattributed = bucket();
  const attribution = { ledger: 0, agentId: 0, none: 0 };
  const ledgerAgents = {};
  for (const e of ledger) {
    const agent = !e.taskId && e.agentId ? agentTask(regFile, e.agentId, { registry, runs }) : null;
    const taskId = e.taskId || agent?.taskId || null;
    const phase = e.phase || agent?.phase || null;
    attribution[e.taskId ? 'ledger' : taskId ? 'agentId' : 'none'] += 1;
    add(totals, e);
    add((byRole[roleName(e.role)] ||= bucket()), e);
    add((byModel[e.model] ||= bucket()), e);
    if (phase) add((byPhase[phase] ||= bucket()), e);
    if (taskId) add((byTask[taskId] ||= bucket()), e);
    else add(unattributed, e);
    if (e.agentId) (ledgerAgents[roleName(e.role)] ||= new Set()).add(e.agentId);
  }

  const prs = trackerPrs(readJsonIfExists(path.join(runDir, 'artifacts', 'pr-tracker.json')));
  const prsPerTask = {};
  for (const p of prs) if (p.taskId) prsPerTask[p.taskId] = (prsPerTask[p.taskId] || 0) + 1;
  const byPr = prs.map((p) => ({ ...p, usd: p.taskId && byTask[p.taskId] ? round(byTask[p.taskId].usd / prsPerTask[p.taskId]) : 0 }));
  const merged = byPr.filter((p) => p.state === 'merged');
  const count = (s) => byPr.filter((p) => p.state === s).length;

  const agentCounts = {};
  for (const r of runs) agentCounts[roleName(r.role)] = (agentCounts[roleName(r.role)] || 0) + 1;
  const fromHistory = runs.length > 0;
  const runsByRole = fromHistory ? agentCounts : Object.fromEntries(Object.entries(ledgerAgents).map(([r, s]) => [r, s.size]));

  return {
    schemaVersion: SCHEMA_VERSION,
    runId,
    generatedAt: new Date(now()).toISOString(),
    runtime,
    sources,
    totals: finish(totals),
    byRole: finishAll(byRole),
    byPhase: finishAll(byPhase),
    byTask: finishAll(byTask),
    byModel: finishAll(byModel),
    unattributed: finish(unattributed),
    attribution,
    prs: {
      merged: merged.length,
      open: count('open'),
      closed: count('closed'),
      runUsdPerMergedPr: merged.length ? round(totals.usd / merged.length) : null,
      taskUsdPerMergedPr: merged.length ? round(merged.reduce((a, p) => a + p.usd, 0) / merged.length) : null,
      byPr: byPr.sort((a, b) => a.pr.localeCompare(b.pr)),
    },
    watcher: watcherOf(readJsonIfExists(path.join(runDir, 'artifacts', 'pr-watch-state.json'))),
    agentRuns: {
      source: fromHistory ? 'agents-log' : 'ledger',
      total: Object.values(runsByRole).reduce((a, b) => a + b, 0),
      byRole: Object.fromEntries(Object.keys(runsByRole).sort().map((k) => [k, runsByRole[k]])),
    },
    budget: budget ? { level: budget.level, messages: budget.messages } : null,
  };
}
