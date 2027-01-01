import fs from 'node:fs';
import { parseArgs } from 'node:util';
import * as st from '../../core/run/state.mjs';
import * as ap from '../../core/run/approvals.mjs';
import * as budget from '../../core/budget/budget.mjs';
import { runtime } from '../../hosts/index.mjs';
import { UsageError } from '../shared/errors.mjs';
import { effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out } from '../shared/io.mjs';

export const meta = {
  name: 'budget',
  usage: [
    'budget status|raise <runId>',
    'budget record <runId> --role R --model M --in N --out N [--phase P] [--task T] [--agent-id A] [--cache-read N] [--cache-write N] [--usd X]',
  ],
};

export const run = async ([action, runId, ...rest]) => {
  const { dir, state } = runCtx(runId);
  const eff = effectiveOf(dir);
  if (action === 'status') {
    out(budget.check(dir, { budgets: eff?.config?.budgets, overrides: state.budgetOverrides, phase: state.currentPhase }));
  } else if (action === 'raise') {
    const { values } = parseArgs({ args: rest, options: { 'run-usd': { type: 'string' }, 'phase-usd': { type: 'string' }, comment: { type: 'string' } } });
    const o = { ...(state.budgetOverrides || {}) };
    if (values['run-usd']) o.perRunUsdMax = Number(values['run-usd']);
    if (values['phase-usd']) o.perPhaseUsdMax = Number(values['phase-usd']);
    if (Object.values(o).some((x) => !(x > 0))) throw new UsageError('budget values must be positive numbers');
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(budget.ledgerPath(dir))) fs.writeFileSync(budget.ledgerPath(dir), '');
    ap.recordDecision(dir, { gate: 'BUDGET', decision: 'approve', comments: values.comment || 'budget raised', data: o });
    state.budgetOverrides = o;
    // Unblock only if spend fits under both limits with the new overrides.
    const c = budget.check(dir, { budgets: eff?.config?.budgets, overrides: o, phase: state.currentPhase });
    if (state.blockedReason === 'budget' && c.level !== 'stop') { state.status = 'running'; delete state.blockedReason; }
    st.saveState(dir, state);
    out({ budgetOverrides: o, level: c.level, messages: c.messages, status: state.status });
  } else if (action === 'record') {
    // Manual/headless usage entry (e.g. from an agent's own usage report, such as `claude -p --output-format json`).
    const { values } = parseArgs({ args: rest, options: {
      role: { type: 'string' }, model: { type: 'string' }, in: { type: 'string' }, out: { type: 'string' }, phase: { type: 'string' },
      task: { type: 'string' }, 'agent-id': { type: 'string' }, 'cache-read': { type: 'string' }, 'cache-write': { type: 'string' }, usd: { type: 'string' },
    } });
    const opt = (k, v) => (v === undefined ? {} : { [k]: v });
    out(budget.record(dir, {
      role: values.role, model: values.model, inputTokens: Number(values.in), outputTokens: Number(values.out),
      ...opt('phase', values.phase), ...opt('taskId', values.task), ...opt('agentId', values['agent-id']),
      ...opt('cacheReadTokens', values['cache-read'] === undefined ? undefined : Number(values['cache-read'])),
      ...opt('cacheWriteTokens', values['cache-write'] === undefined ? undefined : Number(values['cache-write'])),
      ...opt('usd', values.usd === undefined ? undefined : Number(values.usd)),
      runtime: runtime().id,
    }));
  } else throw new UsageError('budget status|raise|record <runId>');
};
