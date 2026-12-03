// Token/cost ledger and budget checks.
import path from 'node:path';
import { appendJsonl, readJsonl } from './fsutil.mjs';
import { validate } from './validate.mjs';

// USD per 1M tokens, first-party API list prices (cached 2026-11-03).
// Override with B2A_PRICES_JSON='{"model":{"in":x,"out":y}}'.
export const PRICES = {
  'claude-fable-5-2': { in: 8, out: 40 },
  'claude-opus-5-5': { in: 4, out: 20 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5 },
};
export const ALIASES = { fable: 'claude-fable-5-2', opus: 'claude-opus-5-5', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' };
export const WARN_RATIO = 0.8;

function prices() {
  if (!process.env.B2A_PRICES_JSON) return PRICES;
  try {
    return { ...PRICES, ...JSON.parse(process.env.B2A_PRICES_JSON) };
  } catch (err) {
    throw new Error(`B2A_PRICES_JSON is not valid JSON: ${err.message}`, { cause: err });
  }
}

/** Cache writes bill at 1.25x input, cache reads at 0.1x input. */
export function estimateUsd(model, inputTokens, outputTokens, { cacheReadTokens = 0, cacheWriteTokens = 0 } = {}) {
  const id = ALIASES[model] || String(model).replace(/\[.*\]$/, '');
  const table = prices();
  const cost = (p) => ((inputTokens + 1.25 * cacheWriteTokens + 0.1 * cacheReadTokens) * p.in + outputTokens * p.out) / 1e6;
  // Unknown model: price at whichever known model costs most for these counts, so budgets stay conservative.
  return table[id] ? cost(table[id]) : Math.max(...Object.values(table).map(cost));
}

export const ledgerPath = (runDir) => path.join(runDir, 'ledger.jsonl');

// Stages before the first build phase; their spend is tagged with the stage name so byPhase covers the whole run.
export const PRE_BUILD_STAGES = new Set(['intake', 'discovery', 'requirements', 'architecture', 'plan']);

/** Ledger `phase` tag for a run state: the build phase (P1..Pn) once one has started, else the pre-build stage. */
export function ledgerPhase(state = {}) {
  if (state.currentPhase) return state.currentPhase;
  return PRE_BUILD_STAGES.has(state.stage) ? state.stage : undefined;
}

export function record(runDir, entry) {
  const full = {
    timestamp: new Date().toISOString(),
    ...entry,
    usd: entry.usd ?? estimateUsd(entry.model, entry.inputTokens, entry.outputTokens, entry),
  };
  const { valid, errors } = validate('ledger-entry.schema.json', full);
  if (!valid) throw new Error(`Invalid ledger entry: ${errors.join('; ')}`);
  appendJsonl(ledgerPath(runDir), full);
  return full;
}

export function totals(runDir) {
  const out = { usd: 0, inputTokens: 0, outputTokens: 0, byPhase: {}, byRole: {} };
  for (const e of readJsonl(ledgerPath(runDir))) {
    out.usd += e.usd;
    out.inputTokens += e.inputTokens;
    out.outputTokens += e.outputTokens;
    if (e.phase) out.byPhase[e.phase] = (out.byPhase[e.phase] || 0) + e.usd;
    out.byRole[e.role] = (out.byRole[e.role] || 0) + e.usd;
  }
  return out;
}

/**
 * @returns {{level: 'ok'|'warn'|'stop', messages: string[], totals: object}}
 */
export function check(runDir, { budgets = {}, overrides = {}, phase } = {}) {
  const t = totals(runDir);
  const limits = [
    ['run', t.usd, overrides.perRunUsdMax ?? budgets.perRunUsdMax],
    ['phase', phase ? t.byPhase[phase] || 0 : 0, phase ? overrides.perPhaseUsdMax ?? budgets.perPhaseUsdMax : undefined],
  ];
  let level = 'ok';
  const messages = [];
  for (const [name, spent, max] of limits) {
    if (!max) continue;
    const ratio = spent / max;
    if (ratio >= 1) {
      level = 'stop';
      messages.push(`${name} budget exhausted: $${spent.toFixed(2)} of $${max}${name === 'phase' ? ` (${phase})` : ''}`);
    } else if (ratio >= WARN_RATIO) {
      if (level === 'ok') level = 'warn';
      messages.push(`${name} budget at ${Math.round(ratio * 100)}%: $${spent.toFixed(2)} of $${max}`);
    }
  }
  return { level, messages, totals: t };
}

const FIELDS = [
  ['inputTokens', 'input_tokens'],
  ['outputTokens', 'output_tokens'],
  ['cacheReadTokens', 'cache_read_input_tokens'],
  ['cacheWriteTokens', 'cache_creation_input_tokens'],
];

/**
 * Sum assistant usage from a Claude Code transcript (JSONL) not yet counted in `seen`.
 * `seen` maps message id -> usage already counted ({inputTokens,...}; null = counted, amount
 * unknown, from the legacy id-list format); a Set of ids is accepted as all-legacy.
 * Streaming repeats a message id with growing usage: take the per-field max per id and count
 * only the increase over `seen`.
 * @returns {{byModel: object, seenByModel: object, ids: string[]}} seenByModel[model][id] is the
 *   new usage to store in `seen` once that model's ledger entry is written.
 */
export function usageFromTranscript(text, seen = {}) {
  if (seen instanceof Set) seen = Object.fromEntries([...seen].map((id) => [id, null]));
  const latest = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const m = e.message;
    if (!m?.usage || !m.id || seen[m.id] === null) continue;
    const cur = latest.get(m.id) || { model: m.model || 'unknown', usage: Object.fromEntries(FIELDS.map(([k]) => [k, 0])) };
    for (const [k, src] of FIELDS) cur.usage[k] = Math.max(cur.usage[k], m.usage[src] || 0);
    latest.set(m.id, cur);
  }
  const byModel = {};
  const seenByModel = {};
  const ids = [];
  for (const [id, { model, usage }] of latest) {
    const prior = seen[id] || {};
    const delta = FIELDS.map(([k]) => [k, Math.max(0, usage[k] - (prior[k] || 0))]);
    if (delta.every(([, v]) => !v)) continue;
    ids.push(id);
    const t = (byModel[model] ||= Object.fromEntries(FIELDS.map(([k]) => [k, 0])));
    for (const [k, v] of delta) t[k] += v;
    // Never lower a stored value: a partial record must not re-open already-counted tokens.
    (seenByModel[model] ||= {})[id] = Object.fromEntries(FIELDS.map(([k]) => [k, Math.max(usage[k], prior[k] || 0)]));
  }
  return { byModel, seenByModel, ids };
}
