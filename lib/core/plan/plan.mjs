// plan.json checks, parallel batching, cost forecast and plan.md rendering.
import path from 'node:path';
import { estimateUsd } from '../budget/budget.mjs';

/** Static prefix of a glob (up to first wildcard segment). */
function staticPrefix(glob) {
  const segs = glob.split('/');
  const i = segs.findIndex((s) => /[*?[{]/.test(s));
  const exact = i === -1;
  // `..` after a wildcard can climb anywhere: unbounded.
  if (!exact && segs.slice(i).includes('..')) return { prefix: '', exact: false };
  const prefix = path.posix.normalize(segs.slice(0, exact ? segs.length : i).join('/') || '.').replace(/\/$/, '');
  return { prefix: prefix === '.' ? '' : prefix, exact };
}

/** Conservative overlap: true unless the globs are provably disjoint. */
export function globsOverlap(a, b) {
  const pa = staticPrefix(a);
  const pb = staticPrefix(b);
  if (pa.exact && pb.exact) return pa.prefix === pb.prefix;
  const under = (x, y) => y === '' || x === y || x.startsWith(`${y}/`);
  if (pa.exact) return under(pa.prefix, pb.prefix);
  if (pb.exact) return under(pb.prefix, pa.prefix);
  return under(pa.prefix, pb.prefix) || under(pb.prefix, pa.prefix);
}

function filesConflict(t1, t2) {
  return t1.filesOwned.some((a) => t2.filesOwned.some((b) => globsOverlap(a, b)));
}

/** Topological order of tasks; throws on unknown deps or cycles. */
export function topoSort(tasks) {
  const ids = new Set(tasks.map((t) => t.id));
  for (const t of tasks) for (const d of t.dependsOn) if (!ids.has(d)) throw new Error(`task ${t.id} depends on unknown task ${d}`);
  const order = [];
  const state = new Map();
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const visit = (id, stack) => {
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'visiting') throw new Error(`dependency cycle: ${[...stack, id].join(' -> ')}`);
    state.set(id, 'visiting');
    for (const d of byId.get(id).dependsOn) visit(d, [...stack, id]);
    state.set(id, 'done');
    order.push(byId.get(id));
  };
  for (const t of tasks) visit(t.id, []);
  return order;
}

/**
 * Batches of tasks that may run in parallel: all deps satisfied by earlier batches,
 * pairwise-disjoint filesOwned, at most maxParallel per batch.
 */
export function parallelBatches(tasks, maxParallel = 4) {
  topoSort(tasks);
  const done = new Set();
  const remaining = [...tasks];
  const batches = [];
  while (remaining.length) {
    const batch = [];
    for (const t of remaining) {
      if (batch.length >= maxParallel) break;
      if (!t.dependsOn.every((d) => done.has(d))) continue;
      if (batch.some((b) => filesConflict(b, t))) continue;
      batch.push(t);
    }
    if (!batch.length) throw new Error('cannot schedule remaining tasks (internal error)');
    for (const t of batch) {
      done.add(t.id);
      remaining.splice(remaining.indexOf(t), 1);
    }
    batches.push(batch.map((t) => t.id));
  }
  return batches;
}

/** Cross-artifact checks a JSON schema cannot express. */
export function checkPlan(plan, { requirements, roles = [] } = {}) {
  const errors = [];
  if (!plan.phases?.length) return ['plan has no phases'];
  const reqIds = new Set((requirements?.requirements || []).map((r) => r.id));
  const musts = (requirements?.requirements || []).filter((r) => r.priority === 'must').map((r) => r.id);
  const phaseIds = new Set();
  const taskIds = new Set();
  for (const ph of plan.phases) {
    if (phaseIds.has(ph.id)) errors.push(`duplicate phase id ${ph.id}`);
    phaseIds.add(ph.id);
    for (const r of ph.scope) if (requirements && !reqIds.has(r)) errors.push(`${ph.id}: scope references unknown requirement ${r}`);
    for (const t of ph.tasks) {
      if (taskIds.has(t.id)) errors.push(`duplicate task id ${t.id}`);
      taskIds.add(t.id);
      if (roles.length && !roles.includes(t.ownerRole)) errors.push(`${t.id}: ownerRole "${t.ownerRole}" has no valid agent profile`);
    }
    try {
      topoSort(ph.tasks);
    } catch (err) {
      errors.push(`${ph.id}: ${err.message} (tasks may only depend on tasks in the same phase)`);
    }
  }
  if (requirements) {
    const mvp = new Set(plan.phases[0].scope);
    const missing = musts.filter((m) => !mvp.has(m));
    if (missing.length) errors.push(`MVP (${plan.phases[0].id}) must cover every must requirement; missing: ${missing.join(', ')}`);
    const inLater = plan.phases.slice(1).flatMap((p) => p.scope);
    const couldInMvp = (requirements.requirements || []).filter((r) => ['could', 'wont'].includes(r.priority) && mvp.has(r.id)).map((r) => r.id);
    if (couldInMvp.length) errors.push(`MVP should be the smallest slice; remove could/wont items: ${couldInMvp.join(', ')}`);
    const wont = (requirements.requirements || []).filter((r) => r.priority === 'wont' && inLater.includes(r.id)).map((r) => r.id);
    if (wont.length) errors.push(`wont requirements scheduled in a phase: ${wont.join(', ')}`);
  }
  return errors;
}

/** Forecast per phase from estimateTokens, priced at the owner role's model (assume 3:1 in:out). */
export function forecast(plan, roleModels = {}) {
  const phases = plan.phases.map((ph) => {
    let usd = 0;
    let tokens = 0;
    for (const t of ph.tasks) {
      tokens += t.estimateTokens;
      usd += estimateUsd(roleModels[t.ownerRole] || 'sonnet', Math.round(t.estimateTokens * 0.75), Math.round(t.estimateTokens * 0.25));
    }
    // review + QA + integration overhead
    usd *= 1.5;
    return { id: ph.id, tokens, usd: Math.round(usd * 100) / 100 };
  });
  return { phases, totalUsd: Math.round(phases.reduce((a, p) => a + p.usd, 0) * 100) / 100 };
}

const list = (xs) => (xs?.length ? xs.map((x) => `- ${x}`).join('\n') : '- none');

/** Render plan.md for G2. Deterministic: same inputs give the same bytes. */
export function renderPlan({ plan, requirements, architecture, effective, forecastResult, budgets = {}, impact, humanPrs }) {
  const reqTitle = new Map((requirements?.requirements || []).map((r) => [r.id, `${r.title} (${r.priority})`]));
  const out = [];
  out.push(`# Plan v${plan.version}`, '');
  out.push('## Summary and approved scope', '', requirements?.summary || '(no summary)', '');
  const musts = (requirements?.requirements || []).filter((r) => r.priority === 'must');
  out.push(`Requirements: ${requirements?.requirements?.length ?? 0} (${musts.length} must)`, '');
  if (impact) {
    // Existing projects: the flows at risk as one short list, then where the change lands.
    out.push('## Flows at risk', '');
    out.push(list(impact.flowsAtRisk.map((f) => `${f.id} ${f.name} (${f.risk}): ${f.why}`)), '');
    out.push(`Repos touched: ${impact.repos.map((r) => `${r.name}${r.new ? ' (new)' : ''}`).join(', ')}. Test gaps with a regression-test task: ${impact.gaps.map((g) => g.id).join(', ') || 'none'}.`, '');
    if (humanPrs?.overlaps?.length) {
      out.push('**Open human PRs touching the same files:**', '');
      out.push(list(humanPrs.overlaps.map((o) => `${o.task} overlaps ${o.repo}#${o.pr}${o.author ? ` by ${o.author}` : ''}: ${o.files.join(', ')}`)), '');
    }
  }
  out.push('## Stack and architecture', '');
  out.push('| Area | Choice | Origin | Reason |', '|---|---|---|---|');
  for (const [k, v] of Object.entries(architecture?.stack || {})) {
    const choice = typeof v.choice === 'object' ? JSON.stringify(v.choice) : String(v.choice);
    out.push(`| ${k} | ${choice.replace(/\|/g, '\\|')} | ${v.origin} | ${(v.reason || '').replace(/\|/g, '\\|')} |`);
  }
  if (effective?.conflicts?.length) {
    out.push('', '**Config conflicts (locked keys were not overridden):**', '');
    for (const c of effective.conflicts) out.push(`- \`${c.key}\` locked by ${c.lockedBy}; ${c.attemptedBy} tried ${JSON.stringify(c.attemptedValue)}`);
  }
  out.push('', '## Phases', '');
  for (const ph of plan.phases) {
    const f = forecastResult?.phases.find((p) => p.id === ph.id);
    out.push(`### ${ph.id}: ${ph.name}${ph === plan.phases[0] ? ' (MVP)' : ''}`, '');
    out.push(`**Goal:** ${ph.goal}`, '');
    out.push('**Requirements in scope:**', list(ph.scope.map((id) => `${id} ${reqTitle.get(id) || ''}`.trim())), '');
    out.push('**Deliverables:**', list(ph.deliverables), '');
    out.push('**Exit criteria (testable):**', list(ph.exitCriteria), '');
    out.push(`**Preview environment:** ${ph.previewEnv ? 'yes' : 'no'}`, '');
    out.push('| Task | Owner | Depends on | Files | Est. tokens |', '|---|---|---|---|---|');
    for (const t of ph.tasks) out.push(`| ${t.id} ${t.title} | ${t.ownerRole} | ${t.dependsOn.join(', ') || '-'} | ${t.filesOwned.join(', ')} | ${t.estimateTokens} |`);
    out.push('', '**Risks:**', list(ph.risks), '');
    if (f) out.push(`**Forecast:** ${f.tokens} tokens, ~$${f.usd}${budgets.perPhaseUsdMax ? ` (phase budget $${budgets.perPhaseUsdMax}${f.usd > budgets.perPhaseUsdMax ? ' — OVER BUDGET' : ''})` : ''}`, '');
  }
  out.push('## Risks, assumptions and open questions', '');
  out.push('**Assumptions:**', list(plan.assumptions), '');
  out.push('**Open questions:**', list(plan.openQuestions), '');
  out.push('## Cost forecast', '');
  out.push(`Tech lead forecast: $${plan.costForecastUsd}. Computed: $${forecastResult?.totalUsd ?? 'n/a'}.`);
  if (budgets.perRunUsdMax) out.push(`Run budget: $${budgets.perRunUsdMax}${forecastResult?.totalUsd > budgets.perRunUsdMax ? ' — FORECAST EXCEEDS RUN BUDGET' : ''}.`);
  out.push('');
  return out.join('\n');
}
