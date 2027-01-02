import fs from 'node:fs';
import path from 'node:path';
import * as st from '../../core/run/state.mjs';
import * as budget from '../../core/budget/budget.mjs';
import { readJsonIfExists } from '../../util/fsutil.mjs';
import { effectiveOf, order, runCtx } from '../shared/run-context.mjs';
import { out, projectRoot } from '../shared/io.mjs';

export const meta = {
  name: 'status',
  usage: [
    'status [runId]',
  ],
};

export const run = async ([runId]) => {
  const root = projectRoot();
  const id = runId || st.getActiveRun(root);
  if (!id) {
    const runs = fs.existsSync(st.runsDir(root)) ? fs.readdirSync(st.runsDir(root)).sort() : [];
    out({ active: null, runs });
    return;
  }
  const { dir, state } = runCtx(id);
  const eff = effectiveOf(dir);
  const steps = order(dir);
  out({
    runId: id, stage: state.stage, status: state.status, blockedReason: state.blockedReason,
    currentPhase: state.currentPhase,
    pendingGate: readJsonIfExists(path.join(dir, 'pending-gate.json')),
    next: st.nextStep(state, steps),
    failedSteps: Object.entries(state.steps).filter(([, v]) => v.status === 'failed').map(([k, v]) => ({ step: k, error: v.error, attempts: v.attempts })),
    cost: budget.check(dir, { budgets: eff?.config?.budgets, overrides: state.budgetOverrides, phase: state.currentPhase }),
    stopFile: fs.existsSync(st.stopPath(root)),
  });
};
