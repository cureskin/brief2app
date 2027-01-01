import path from 'node:path';
import { parseArgs } from 'node:util';
import * as st from '../../core/run/state.mjs';
import * as ap from '../../core/run/approvals.mjs';
import { logEvent } from '../../util/fsutil.mjs';
import * as compliance from '../../core/compliance/compliance.mjs';
import { runtime } from '../../hosts/index.mjs';
import { UsageError } from '../shared/errors.mjs';
import { callerSession, out } from '../shared/io.mjs';
import { impactOf, order, phaseIds, runCtx } from '../shared/run-context.mjs';

export const meta = {
  name: 'step',
  usage: [
    'step <runId> <step> <pending|running|done|failed|skipped> [--error msg]',
  ],
};

export const run = async ([runId, step, status, ...rest]) => {
  const { dir } = runCtx(runId);
  if (!['pending', 'running', 'done', 'failed', 'skipped'].includes(status)) throw new UsageError('status must be pending|running|done|failed|skipped');
  const { values } = parseArgs({ args: rest, options: { error: { type: 'string' }, session: { type: 'string' } } });
  st.heartbeat(dir, { session: callerSession(values.session) });
  if (status === 'done' && step.startsWith('gate:')) {
    const [, gate, phase] = step.split(':');
    const r = ap.explain(dir, gate, { phase, phases: phaseIds(dir) });
    if (!r.approved) throw new Error(`Cannot mark ${step} done: ${r.reason}`);
  }
  if (status === 'running' && step.startsWith('build:') && !ap.isApproved(dir, 'G2')) throw new Error('G2 is not approved: no code may be written');
  if (status === 'done' && step === 'triage' && !st.loadState(dir).requestSize) throw new Error('Cannot mark triage done: set the request size first (request-size <runId> bug|small|large|refactor)');
  if (['done', 'skipped'].includes(status) && step === 'compliance-review') {
    const missing = compliance.missingArchitectureFindings(dir);
    if (missing.length) throw new Error(`Cannot mark compliance-review ${status}: run ${missing.join(', ')} in architecture mode first (G2 requires review-findings-<agent>-architecture.json from each)`);
  }
  if (status === 'done' && step === 'impact' && !impactOf(dir)) throw new Error('Cannot mark impact done: artifacts/impact-report.json is missing (the impact-analyst writes it; then run impact check)');
  if (status === 'running' && /^(build|demo):/.test(step)) {
    const s = st.loadState(dir);
    s.currentPhase = step.split(':')[1];
    st.saveState(dir, s);
  }
  const s = st.updateStep(dir, step, status, { ...(values.error ? { error: values.error } : {}), runtime: runtime().id });
  logEvent(path.join(dir, 'logs'), { runId, stage: s.stage, phase: s.currentPhase, role: 'orchestrator', event: 'step', step, status });
  out({ runId, step, status, next: st.nextStep(st.loadState(dir), order(dir)) });
};
