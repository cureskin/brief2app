import path from 'node:path';
import { parseArgs } from 'node:util';
import { PLUGIN_ROOT } from '../../core/setup/deps.mjs';
import { assertValid } from '../../util/validate.mjs';
import * as st from '../../core/run/state.mjs';
import * as ap from '../../core/run/approvals.mjs';
import { readJsonIfExists, writeJson, sha256File } from '../../util/fsutil.mjs';
import * as compliance from '../../core/compliance/compliance.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, effectiveOf, impactOf, phaseIds, runCtx } from '../shared/run-context.mjs';
import { callerSession, out } from '../shared/io.mjs';
import { checkGatePhase, gateChecks } from '../shared/gate-checks.mjs';

export const meta = {
  name: 'gate',
  usage: [
    'gate <runId> <G1..G5> [--phase P1] [--headless]',
  ],
};

export const run = async ([runId, gate, ...rest]) => {
  const { dir, state } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { phase: { type: 'string' }, session: { type: 'string' }, headless: { type: 'boolean', default: false } } });
  if (!ap.GATES[gate]) throw new UsageError(`unknown gate ${gate}`);
  checkGatePhase(gate, values.phase);
  const errors = await gateChecks(dir, gate, values.phase);
  if (errors.length) {
    out({ ready: false, gate, errors });
    process.exitCode = 1;
    return;
  }
  const artifact = ap.gateArtifact(gate, values.phase);
  const sha256 = sha256File(path.join(dir, artifact));
  const approved = ap.isApproved(dir, gate, { phase: values.phase, phases: phaseIds(dir) });
  const result = { ready: true, gate, phase: values.phase, artifact: path.join(dir, artifact), sha256, alreadyApproved: approved };
  // G1 and G2 show the human the controls excluded for this app (officer exclusions first, to confirm) and the inferred facts.
  if (['G1', 'G2'].includes(gate)) {
    const run = compliance.loadRun(dir, { config: effectiveOf(dir)?.config });
    if (run.scope) Object.assign(result, { complianceExcluded: compliance.excludedList(run.scope), complianceInferred: run.scope.inferred, complianceUndetermined: run.review.undetermined, complianceOverrides: run.review.overrides });
    // Existing projects: the flows at risk as one short list, the request size (the human may override it here)
    // and open human PRs that touch the same files as a planned task.
    if (state.mode === 'existing') {
      const report = impactOf(dir);
      Object.assign(result, {
        requestSize: state.requestSize ?? null, combinedScope: st.combinedScope(state),
        flowsAtRisk: (report?.flowsAtRisk ?? []).map(({ id, name, risk, why }) => ({ id, name, risk, why })),
        reposTouched: (report?.repos ?? []).map((r) => r.name),
        humanPrOverlaps: readJsonIfExists(artifactPath(dir, 'human-prs.json'))?.overlaps ?? [],
      });
    }
  }
  if (!approved) {
    st.heartbeat(dir, { session: callerSession(values.session), requireSession: true }); // a stale or anonymous caller may not change gate state of a locked run
    const instructions = `Review ${artifact}${gate === 'G2' ? ' (and artifacts/plan.md)' : ''}, then run: node ${path.join(PLUGIN_ROOT, 'bin', 'brief2app.mjs')} approve ${runId} --gate ${gate}${values.phase ? ` --phase ${values.phase}` : ''} [--decision approve|approve_with_changes|reject] [--comment "..."]; then resume with /brief2app:build --resume ${runId}`;
    // A combined scope and plan approval shows the requirements too: bind the decision to both digests.
    const scopeSha256 = gate === 'G2' && st.combinedScope(state) ? sha256File(artifactPath(dir, 'requirements.json')) : undefined;
    const pending = assertValid('pending-gate.schema.json', { runId, gate, artifact, sha256, ...(scopeSha256 ? { scopeSha256 } : {}), ...(values.phase ? { phase: values.phase } : {}), createdAt: new Date().toISOString(), instructions });
    writeJson(path.join(dir, 'pending-gate.json'), pending);
    state.status = 'awaiting_approval';
    st.saveState(dir, state);
    // A session that stops at a gate must not keep the run locked for the approver.
    if (state.headless || values.headless) st.releaseLock(dir, { session: callerSession(values.session) });
    result.pending = pending;
  }
  out(result);
};
