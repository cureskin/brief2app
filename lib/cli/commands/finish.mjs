import path from 'node:path';
import { parseArgs } from 'node:util';
import * as st from '../../core/run/state.mjs';
import * as ap from '../../core/run/approvals.mjs';
import * as budget from '../../core/budget/budget.mjs';
import { readJsonIfExists, atomicWrite } from '../../util/fsutil.mjs';
import { artifactPath, order, phaseIds, runCtx } from '../shared/run-context.mjs';
import { callerSession, out, projectRoot } from '../shared/io.mjs';

export const meta = {
  name: 'finish',
  usage: [
    'finish <runId>',
  ],
};

export const run = async ([runId, ...rest]) => {
  const { dir, state } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { session: { type: 'string' } } });
  const session = callerSession(values.session);
  st.heartbeat(dir, { session }); // a stale owner may not finish a run another session took over
  // Completion uses the full order (the dispatch order hides phase steps once G2 is invalid) and live approvals.
  const full = order(dir, { full: true });
  const gatesValid = full.filter((s) => s.startsWith('gate:')).every((s) => {
    const [, gate, phase] = s.split(':');
    return ap.isApproved(dir, gate, { phase, phases: phaseIds(dir) });
  });
  if (state.status !== 'rejected' && st.nextStep(state, full) === null && gatesValid) { state.status = 'done'; state.stage = 'done'; }
  const t = budget.totals(dir);
  const decisions = ap.listDecisions(dir);
  const rework = Object.entries(state.steps).filter(([, v]) => (v.attempts || 0) > 1);
  const md = [
    `# Run summary ${runId}`, '',
    `Status: ${state.status} · stage: ${state.stage} · plugin ${state.pluginVersion}`, '',
    '## What was built', '',
    ...(readJsonIfExists(artifactPath(dir, 'plan.json'))?.phases || []).map((p) => `- ${p.id} ${p.name}: ${p.goal} (${state.steps[`gate:G3:${p.id}`]?.status === 'done' ? 'accepted' : 'not accepted'})`), '',
    '## Gates', '',
    '| Gate | Decision | Approver | When |', '|---|---|---|---|',
    ...decisions.map((d) => `| ${d.gate}${d.phase ? `:${d.phase}` : ''} | ${d.decision} | ${d.approver} | ${d.timestamp} |`), '',
    '## Cost', '',
    `Total: $${t.usd.toFixed(2)} (${t.inputTokens} in / ${t.outputTokens} out tokens)`, '',
    ...Object.entries(t.byRole).map(([r, u]) => `- ${r}: $${u.toFixed(2)}`), '',
    '## Failures and rework', '',
    ...(rework.length ? rework.map(([s, v]) => `- ${s}: ${v.attempts} attempts${v.error ? ` (last error: ${v.error})` : ''}`) : ['- none']), '',
  ].join('\n');
  atomicWrite(path.join(dir, 'run-summary.md'), md);
  st.saveState(dir, state);
  st.releaseLock(dir, { session });
  if (st.getActiveRun(projectRoot()) === runId) st.clearActiveRun(projectRoot());
  out({ runId, summary: path.join(dir, 'run-summary.md'), status: state.status });
};
