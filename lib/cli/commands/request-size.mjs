import path from 'node:path';
import { parseArgs } from 'node:util';
import * as st from '../../core/run/state.mjs';
import * as ap from '../../core/run/approvals.mjs';
import { logEvent } from '../../util/fsutil.mjs';
import { UsageError } from '../shared/errors.mjs';
import { order, runCtx } from '../shared/run-context.mjs';
import { out } from '../shared/io.mjs';

export const meta = {
  name: 'request-size',
  usage: [
    'request-size <runId> bug|small|large|refactor [--reason ...]',
  ],
};

export const run = async ([runId, size, ...rest]) => {
  const { dir, state } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { reason: { type: 'string' } } });
  if (!st.REQUEST_SIZES.includes(size)) throw new UsageError(`request-size <runId> ${st.REQUEST_SIZES.join('|')} [--reason "..."]`);
  if (state.mode !== 'existing') throw new Error('request sizes apply to existing-project runs (init-run --project)');
  // The human may override the size at the first gate, before any scope or plan decision exists.
  const decided = ap.listDecisions(dir).filter((d) => ['G1', 'G2'].includes(d.gate));
  if (decided.length && size !== state.requestSize) throw new Error(`the size cannot change after a ${decided[0].gate} decision; reject the gate and start a new run with the right size`);
  const before = state.requestSize;
  state.requestSize = size;
  if (values.reason) state.requestSizeReason = values.reason;
  st.saveState(dir, state);
  logEvent(path.join(dir, 'logs'), { runId, stage: state.stage, role: 'orchestrator', event: 'request-size', from: before ?? null, to: size });
  out({ runId, requestSize: size, previous: before ?? null, combinedScope: st.combinedScope(state), next: st.nextStep(st.loadState(dir), order(dir)), steps: order(dir) });
};
