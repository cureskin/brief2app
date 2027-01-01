import * as st from '../../core/run/state.mjs';
import * as ap from '../../core/run/approvals.mjs';
import { order, runCtx } from '../shared/run-context.mjs';
import { out } from '../shared/io.mjs';

export const meta = {
  name: 'next',
  usage: [
    'next <runId>',
  ],
};

export const run = async ([runId]) => {
  const { dir, state } = runCtx(runId);
  const steps = order(dir);
  const step = st.nextStep(state, steps);
  const g2 = ap.isApproved(dir, 'G2');
  out({ runId, status: state.status, blockedReason: state.blockedReason, step, g2Approved: g2,
    ...(state.mode === 'existing' ? { mode: 'existing', requestSize: state.requestSize ?? null, combinedScope: st.combinedScope(state) } : {}),
    steps: steps.map((s) => ({ step: s, status: state.steps[s]?.status ?? 'pending' })) });
};
