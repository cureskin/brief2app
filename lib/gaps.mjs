// Deterministic post-processing of gap-report.json and G1 gap decisions.
const RANK = { high: 3, medium: 2, low: 1 };
const EFFORT = { S: 1, M: 2, L: 3 };

/**
 * Normalize: label evidence-less items unverified (never drop them silently), drop
 * duplicates by normalized title, rank by impact/effort, optionally cap at maxItems
 * (rejected-by-skeptic items go last). Nothing is ever set to must here.
 */
export function normalize(report, { maxItems = Infinity } = {}) {
  const seen = new Map();
  for (const item of report.items) {
    const key = item.title.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim() || item.title;
    const it = { ...item };
    if (!it.evidence.length && it.verification === 'verified') it.verification = 'unverified';
    if (it.source.startsWith('persona:') && it.verification === 'verified' && !it.evidence.length) it.verification = 'assumption';
    if (it.recommendedPriority === 'must' && it.source !== 'brief') it.recommendedPriority = 'should';
    if (!seen.has(key)) seen.set(key, it);
  }
  const score = (i) => (i.skepticVerdict === 'rejected' ? -100 : 0) + (RANK[i.impact] * 10) / EFFORT[i.effort] + RANK[i.confidence];
  const items = [...seen.values()].sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id));
  return { ...report, items: items.slice(0, maxItems), dropped: Math.max(0, items.length - maxItems) };
}

/** Apply human G1 decisions {accepted:[ids], rejected:[ids]} to gap report + requirements. */
export function applyDecisions(report, requirements, { accepted = [], rejected = [] }) {
  const both = accepted.filter((a) => rejected.includes(a));
  if (both.length) throw new Error(`gap items both accepted and rejected: ${both.join(', ')}`);
  const known = new Set(report.items.map((i) => i.id));
  const unknown = [...accepted, ...rejected].filter((id) => !known.has(id));
  if (unknown.length) throw new Error(`unknown gap ids: ${unknown.join(', ')}`);
  const items = report.items.map((i) => ({
    ...i,
    ...(accepted.includes(i.id) ? { humanDecision: 'accepted' } : rejected.includes(i.id) ? { humanDecision: 'rejected' } : {}),
  }));
  const reqs = requirements.requirements.filter((r) => !rejected.includes(r.origin));
  return {
    report: { ...report, items, version: report.version + (accepted.length || rejected.length ? 1 : 0) },
    requirements: { ...requirements, requirements: reqs, version: requirements.version + (reqs.length !== requirements.requirements.length ? 1 : 0) },
  };
}

/** G1 rule: a requirement originating from a gap item can be must only if the human accepted it. */
export function checkGapMusts(report, requirements) {
  const decision = new Map(report.items.map((i) => [i.id, i.humanDecision]));
  return requirements.requirements
    .filter((r) => /^GAP-/.test(r.origin) && r.priority === 'must' && decision.get(r.origin) !== 'accepted')
    .map((r) => `${r.id} is must but its gap item ${r.origin} was not accepted by a human`);
}
