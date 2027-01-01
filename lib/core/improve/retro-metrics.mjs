// The retro measures before it proposes (ADR-028). `brief2app retro inputs <run>` turns the run's measured data into
// one file the retro agent cites, artifacts/retro-inputs.json (retro-inputs.schema.json): flat metrics from
// cost-report.json (PR-03: cost by role, phase, task and model, cache-read share, cost per merged PR, watcher wakes,
// agent runs per role), one entry per code-graph engine from the run's and the onboarding's engine-report.json
// (PR-09) with its trend against the previous retros of the same org, and draft engine proposals. Engines are
// required (ADR-030), so a missing engine report is recorded as an error condition, never a normal skip.
// `brief2app retro check <run>` then stamps the measured data into retro.json and refuses a proposal whose cited
// metric is not in the inputs with the same value. No LLM, no thresholds: the human judges at G5.
import path from 'node:path';
import { readJsonIfExists } from '../../util/fsutil.mjs';
import { ENGINE_KEYS } from '../../infra/engines/index.mjs';

export const INPUTS_FILE = 'retro-inputs.json';
export const SOURCES = Object.freeze(['cost-report.json', 'engine-report.json', 'pr-watch-state.json', 'qa-report.json', 'review-findings.json', 'approvals.jsonl', 'ledger.jsonl', 'lessons.json', 'previous-retros']);
/** Sources whose values retro-inputs.json holds, so a cited value is checked against it. */
const VERIFIED = new Set(['cost-report.json', 'engine-report.json', 'lessons.json']);
const MAX_TASKS = 10;
const round = (n, d = 6) => (typeof n === 'number' && Number.isFinite(n) ? Math.round(n * 10 ** d) / 10 ** d : n);

/** The engines.<key> of an engine id (codegraph -> impact, codebase-memory-mcp -> systemMap), or null. */
export const engineKey = (id) => Object.entries(ENGINE_KEYS).find(([, ids]) => ids.includes(id))?.[0] ?? null;

/** Flat, citable metrics of a cost report: [{ name, value, unit, source }]. Null values are left out. */
export function costMetrics(report) {
  if (!report) return [];
  const out = [];
  const m = (name, value, unit) => { if (value !== null && value !== undefined) out.push({ name, value: round(value), unit, source: 'cost-report.json' }); };
  m('cost.totalUsd', report.totals?.usd, 'usd');
  m('cost.cacheReadShare', report.totals?.cacheReadShare, 'ratio');
  m('cost.unattributedUsd', report.unattributed?.usd, 'usd');
  for (const [k, b] of Object.entries(report.byRole ?? {})) { m(`cost.byRole.${k}.usd`, b.usd, 'usd'); m(`cost.byRole.${k}.cacheReadShare`, b.cacheReadShare, 'ratio'); }
  for (const [k, b] of Object.entries(report.byPhase ?? {})) m(`cost.byPhase.${k}.usd`, b.usd, 'usd');
  for (const [k, b] of Object.entries(report.byModel ?? {})) m(`cost.byModel.${k}.usd`, b.usd, 'usd');
  // The costliest tasks only: enough to cite a rework hot spot without listing every task.
  for (const [k, b] of Object.entries(report.byTask ?? {}).sort((a, c) => c[1].usd - a[1].usd || a[0].localeCompare(c[0])).slice(0, MAX_TASKS)) m(`cost.byTask.${k}.usd`, b.usd, 'usd');
  const att = report.attribution ?? {};
  const entries = (att.ledger ?? 0) + (att.agentId ?? 0) + (att.none ?? 0);
  if (entries) m('cost.unattributedEntryShare', (att.none ?? 0) / entries, 'ratio');
  m('prs.merged', report.prs?.merged, 'count');
  m('prs.open', report.prs?.open, 'count');
  m('prs.closed', report.prs?.closed, 'count');
  m('prs.runUsdPerMergedPr', report.prs?.runUsdPerMergedPr, 'usd');
  m('prs.taskUsdPerMergedPr', report.prs?.taskUsdPerMergedPr, 'usd');
  if (report.watcher) {
    m('watcher.wakes', report.watcher.wakes, 'count');
    for (const [k, v] of Object.entries(report.watcher.byReason ?? {})) m(`watcher.wakes.${k}`, v, 'count');
  }
  m('agentRuns.total', report.agentRuns?.total, 'count');
  for (const [k, v] of Object.entries(report.agentRuns?.byRole ?? {})) m(`agentRuns.byRole.${k}`, v, 'count');
  return out;
}

const SECTION_KEYS = ['systemMap', 'flows', 'impact'];

/**
 * One entry per engine across the given reports (the run's: impact; the onboarding's: systemMap, flows), summed
 * over call sites: { id, version, status, reason?, callSites[], added, confirmed, contradicted, scriptOnly, timeMs,
 * costUsd }. `ran` when any call site ran; otherwise the engine's own status (unavailable, off, ...).
 */
export function engineEntries(reports) {
  const byId = new Map();
  for (const { scope, report } of reports) {
    for (const e of report?.engines ?? []) {
      const cur = byId.get(e.id) ?? { id: e.id, version: e.version, status: e.status, ...(e.reason ? { reason: e.reason } : {}), callSites: [], added: 0, confirmed: 0, contradicted: 0, scriptOnly: 0, timeMs: 0, costUsd: null };
      for (const key of SECTION_KEYS) {
        const s = e.callSites?.[key];
        if (!s) continue;
        cur.callSites.push({ scope, callSite: key, status: s.status, added: s.added.count, confirmed: s.confirmed.count, contradicted: s.contradicted.count, timeMs: s.time.indexMs + s.time.queryMs, costUsd: s.cost?.usd ?? null });
        if (s.status !== 'ran') continue;
        cur.status = 'ran';
        delete cur.reason;
        cur.added += s.added.count;
        cur.confirmed += s.confirmed.count;
        cur.contradicted += s.contradicted.count;
        cur.scriptOnly += s.scriptOnly;
        cur.timeMs += s.time.indexMs + s.time.queryMs;
        if (s.cost) cur.costUsd = round((cur.costUsd ?? 0) + s.cost.usd);
      }
      if (cur.status !== 'ran' && e.status === 'ran') cur.status = 'ran';
      byId.set(e.id, cur);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

const mean = (xs) => (xs.length ? round(xs.reduce((a, b) => a + b, 0) / xs.length, 2) : null);

/** Trend of an engine against earlier retros' entries of the same org: means of their counts, or null without any. */
export function engineTrend(entry, previous, org) {
  const prev = previous.filter((r) => (r.org ?? null) === (org ?? null)).flatMap((r) => (r.engines ?? []).filter((e) => e.id === entry.id && e.status === 'ran'));
  if (!prev.length) return null;
  const costs = prev.map((e) => e.costUsd).filter((x) => typeof x === 'number');
  return { runs: prev.length, added: mean(prev.map((e) => e.added ?? 0)), confirmed: mean(prev.map((e) => e.confirmed ?? 0)), contradicted: mean(prev.map((e) => e.contradicted ?? 0)), costUsd: costs.length ? mean(costs) : null };
}

/** Citable metrics of the engine entries (source engine-report.json). */
export function engineMetrics(entries) {
  const out = [];
  for (const e of entries.filter((x) => x.status === 'ran')) {
    for (const k of ['added', 'confirmed', 'contradicted', 'timeMs']) out.push({ name: `engines.${e.id}.${k}`, value: e[k], unit: k === 'timeMs' ? 'ms' : 'count', source: 'engine-report.json' });
    if (e.costUsd !== null) out.push({ name: `engines.${e.id}.costUsd`, value: e.costUsd, unit: 'usd', source: 'engine-report.json' });
  }
  return out;
}

/** The adapter file of an engine, the first place a plugin fix for it looks. */
const ADAPTER_FILES = Object.freeze({ codegraph: 'lib/infra/engines/codegraph.mjs', 'codebase-memory-mcp': 'lib/infra/engines/codebase-memory.mjs' });
/** Where a pin bump goes (ADR-030): PINNED and PINNED_INSTALL in lib/infra/tools.mjs, plus codegraph's committed lockfile. */
const PIN_FILES = Object.freeze({ codegraph: ['lib/infra/tools.mjs', 'defaults/engines/codegraph/package-lock.json'], 'codebase-memory-mcp': ['lib/infra/tools.mjs'] });

/**
 * Draft engine proposals, one rule only: an engine that ran, contradicted the scripts and added nothing gets a
 * generic plugin proposal for the human: investigate its adapter and output parser, or bump its pin, citing the
 * report values. Engines are required (human decision 2026-12-28, ADR-030): the retro never proposes turning one
 * off; `engines.<key>: off` stays an explicit org opt-out the org decides on its own. Anything else (cost against
 * value, a new known gap a script should cover) is the retro agent's judgement; the human decides at G5.
 */
export function engineProposals(entries) {
  const out = [];
  for (const e of entries.filter((x) => x.status === 'ran' && x.added === 0 && x.contradicted > 0)) {
    const key = engineKey(e.id);
    if (!key) continue;
    const cite = (k, unit) => ({ name: `engines.${e.id}.${k}`, value: e[k], unit, source: 'engine-report.json' });
    out.push({
      slug: `engine-${e.id}-contradicts`,
      title: `fix(engines): investigate why ${e.id} only contradicted the scripts`,
      scope: 'generic',
      rationale: `${e.id}@${e.version} (engines.${key}) added ${e.added} items and contradicted the scripts ${e.contradicted} times. Check the adapter and its output parser against the contradiction examples in engine-report.json, or bump the pin (PINNED and PINNED_INSTALL; engines outdated lists newer releases).`.slice(0, 300),
      files: [ADAPTER_FILES[e.id], ...PIN_FILES[e.id]],
      metrics: [cite('added', 'count'), cite('contradicted', 'count'), cite('timeMs', 'ms'), ...(e.costUsd !== null ? [cite('costUsd', 'usd')] : [])],
      expected: `engines.${e.id}.contradicted falls and engines.${e.id}.added rises above 0 on later runs; the scripts' output is unchanged`,
    });
  }
  return out;
}

/** True when a proposal would turn a code-graph engine off (a configChange, or `engines.<key>: off` in its text or patch). */
export function turnsEngineOff(p) {
  if (/^engines\./.test(p.configChange?.key ?? '') && String(p.configChange.value) === 'off') return true;
  return /\bengines\.(systemMap|impact)\b["']?\s*[:=]\s*["']?off\b/.test(`${p.title} ${p.rationale} ${p.patch ?? ''}`)
    || /^\+\s*(systemMap|impact)\s*:\s*["']?off\b/m.test(p.patch ?? '');
}

/** Metric values of earlier retros of the same org: { name: [values, newest first] }. */
function previousValues(previous, org) {
  const out = {};
  for (const r of previous.filter((x) => (x.org ?? null) === (org ?? null))) {
    for (const m of r.metrics ?? []) (out[m.name] ||= []).push(m.value);
  }
  return out;
}

/**
 * The retro's inputs (retro-inputs.schema.json). `costReport`: cost-report.json or null; `engineReports`:
 * [{ scope: 'run'|'onboarding', file, report|null }]; `previous`: earlier retro.json objects, newest first (the
 * current run excluded); `org`: the org name from the effective config.
 */
export function buildInputs({ runId, org = null, costReport = null, engineReports = [], previous = [], lessons = { lessons: [], metrics: [] }, now = new Date() }) {
  const missing = [];
  if (!costReport) missing.push({ name: 'cost-report.json', reason: 'no cost report: run "cost report <run>" first' });
  const present = engineReports.filter((x) => x.report);
  const entries = engineEntries(present).map((e) => ({ ...e, trend: engineTrend(e, previous, org) }));
  const enginesReason = present.length ? (entries.length ? null : 'engine report missing: the engine reports list no engine') : 'engine report missing: no engine-report.json for this run or its project (engines are required, so onboarding and impact analyze must write it; check the engine install)';
  if (enginesReason) missing.push({ name: 'engine-report.json', reason: enginesReason });
  const metrics = [...costMetrics(costReport), ...engineMetrics(entries), ...lessons.metrics];
  const prev = previousValues(previous, org);
  for (const m of metrics) if (prev[m.name]) m.previous = prev[m.name].slice(0, 10);
  if (costReport && !costReport.watcher) missing.push({ name: 'watcher.wakes', reason: 'the PR watcher never exited in this run (cost report watcher is null)' });
  if (costReport && costReport.prs?.merged === 0) missing.push({ name: 'prs.runUsdPerMergedPr', reason: 'no merged PR in pr-tracker.json' });
  return {
    version: 1, runId, org, generatedAt: now.toISOString(),
    sources: {
      costReport: Boolean(costReport),
      engineReports: engineReports.map((x) => ({ scope: x.scope, file: x.file, present: Boolean(x.report) })),
      previousRetros: previous.filter((r) => (r.org ?? null) === (org ?? null)).length,
    },
    metrics, engines: entries, ...(lessons.lessons.length ? { lessons: lessons.lessons } : {}), ...(enginesReason ? { enginesReason } : {}),
    draftProposals: engineProposals(entries), missing,
  };
}

const sameValue = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a)) : a === b);

/**
 * Stamp the measured data into the retro (org, metrics, engines) and check its proposals against the inputs. Errors:
 * a cited metric that is not in the inputs or has another value or source; a generic proposal with no metric that
 * is not flagged `unmeasured`; a draft engine proposal left out; a proposal to turn a code-graph engine off (engines
 * are required; `engines.<key>: off` is an opt-out the org decides on its own, never a retro proposal).
 * Returns { retro, errors, warnings }.
 */
export function checkRetro(retro, inputs) {
  const errors = [];
  const warnings = [];
  const byName = new Map(inputs.metrics.map((m) => [m.name, m]));
  for (const p of retro.proposals ?? []) {
    for (const m of p.metrics ?? []) {
      const known = byName.get(m.name);
      if (!VERIFIED.has(m.source)) continue; // counted by the agent from QA, review or approval files: not re-derived here
      if (!known) errors.push(`${p.slug}: metric ${m.name} is not in ${INPUTS_FILE}`);
      else if (known.source !== m.source) errors.push(`${p.slug}: metric ${m.name} comes from ${known.source}, not ${m.source}`);
      else if (!sameValue(known.value, m.value)) errors.push(`${p.slug}: metric ${m.name} is ${known.value} in ${INPUTS_FILE}, not ${m.value}`);
    }
    if (!(p.metrics ?? []).length && !p.unmeasured && p.scope !== 'org') errors.push(`${p.slug}: a generic proposal needs metrics (or "unmeasured": true)`);
    if (!(p.metrics ?? []).length && p.scope === 'org') warnings.push(`${p.slug}: unmeasured org proposal`);
    if (turnsEngineOff(p)) errors.push(`${p.slug}: the retro never proposes turning a code-graph engine off (engines are required, ADR-030); propose a plugin fix instead`);
  }
  for (const d of inputs.draftProposals ?? []) {
    if (!(retro.proposals ?? []).some((p) => p.slug === d.slug)) errors.push(`draft engine proposal ${d.slug} from ${INPUTS_FILE} is missing (keep it; the human may drop it at G5)`);
  }
  const stamped = { ...retro, org: inputs.org ?? null, metrics: inputs.metrics.map(({ name, value, unit, source }) => ({ name, value, unit, source })), engines: inputs.engines, ...(inputs.enginesReason ? { enginesReason: inputs.enginesReason } : {}) };
  if (!inputs.enginesReason) delete stamped.enginesReason;
  return { retro: stamped, errors, warnings };
}

/** Engine reports a run's retro reads: the run's own and, in existing-project mode, the onboarding's. */
export function engineReportFiles(runDir, onboardingDir) {
  return [
    { scope: 'run', file: path.join(runDir, 'artifacts', 'engine-report.json') },
    ...(onboardingDir ? [{ scope: 'onboarding', file: path.join(onboardingDir, 'engine-report.json') }] : []),
  ].map((x) => ({ ...x, report: readJsonIfExists(x.file) }));
}
