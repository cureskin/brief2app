import { check } from '../../core/budget/budget.mjs';

const SPAWN_TOOLS = new Set(['Agent', 'Task']);

/** No new subagent once the run or the current phase has used its budget; recomputed on every call, so a raise unblocks. */
export const budgetSpawn = {
  id: 'budget-spawn',
  events: ['tool.before'],
  check(event, facts) {
    if (!facts.run?.dir || !SPAWN_TOOLS.has(event.tool)) return null;
    const { state } = facts;
    const b = check(facts.run.dir, { budgets: facts.effective?.config?.budgets || {}, overrides: state.budgetOverrides || {}, phase: state.currentPhase });
    if (b.level !== 'stop') return null;
    return `${b.messages.filter((m) => /exhausted/.test(m)).join('; ')}; run is blocked: budget. Raise it with: brief2app budget raise ${facts.run.runId}`;
  },
};
