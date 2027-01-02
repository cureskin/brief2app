import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { parseYamlSafe, validateLayer, ORG_LAYERS } from '../../core/config/resolve.mjs';
import * as st from '../../core/run/state.mjs';
import * as ap from '../../core/run/approvals.mjs';
import { readJsonIfExists, atomicWrite, sha256File } from '../../util/fsutil.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, effectiveOf, phaseIds, runCtx } from '../shared/run-context.mjs';
import { checkGatePhase, gateChecks } from '../shared/gate-checks.mjs';
import { out, projectRoot } from '../shared/io.mjs';

/** After G2 with no org stack: persist the architect's confirmed stack for future runs. */
function writeProjectConfig(dir) {
  const eff = effectiveOf(dir);
  const arch = readJsonIfExists(artifactPath(dir, 'architecture.json'));
  const file = path.join(projectRoot(), '.brief2app', 'project-config.yaml');
  if (!arch || fs.existsSync(file) || eff?.sources?.some((s) => s.layer.startsWith('org') || [...ORG_LAYERS, 'managed'].includes(s.layer))) return;
  const keys = Object.entries(arch.stack).filter(([, v]) => v.origin === 'architect');
  if (!keys.length) return;
  const lines = ['# Stack confirmed at G2 by brief2app. Edit freely; used as the project config layer.', 'schemaVersion: 1'];
  const grouped = {};
  for (const [k, v] of keys) {
    const [top, ...restKey] = k.split('.');
    if (!restKey.length) grouped[top] = v.choice;
    else (grouped[top] ||= {})[restKey.join('.')] = v.choice;
  }
  for (const [k, v] of Object.entries(grouped)) lines.push(`${k}: ${JSON.stringify(v)}`);
  const text = `${lines.join('\n')}\n`;
  try {
    validateLayer(parseYamlSafe(text, file), file, { project: true });
    atomicWrite(file, text);
  } catch (err) {
    process.stderr.write(`warning: not writing project-config.yaml: ${err.message}\n`);
  }
}

export const meta = {
  name: 'approve',
  usage: [
    'approve <runId> --gate G2 [--phase P1] [--decision ...] [--comment ...] [--sha256 <digest shown by gate>]',
  ],
};

export const run = async ([runId, ...rest]) => {
  const { dir, state } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: {
    gate: { type: 'string' }, phase: { type: 'string' }, decision: { type: 'string', default: 'approve' },
    comment: { type: 'string' }, data: { type: 'string' }, sha256: { type: 'string' }, 'scope-sha256': { type: 'string' },
  } });
  if (!values.gate) throw new UsageError('approve <runId> --gate G1..G5');
  if (!ap.GATES[values.gate]) throw new UsageError(`unknown gate ${values.gate}`);
  checkGatePhase(values.gate, values.phase);
  if (!['approve', 'approve_with_changes', 'reject'].includes(values.decision)) throw new UsageError('--decision approve|approve_with_changes|reject');
  if (values.decision !== 'reject') {
    const errors = await gateChecks(dir, values.gate, values.phase);
    if (errors.length) throw new Error(`${values.gate} cannot be approved:\n  - ${errors.join('\n  - ')}`);
  }
  const data = values.data ? JSON.parse(values.data) : undefined;
  // Bind the decision to the digest the gate presented (--sha256, else the pending request for this gate).
  const pending = readJsonIfExists(path.join(dir, 'pending-gate.json'));
  const shown = values.sha256 ?? (pending?.gate === values.gate && pending.phase === values.phase ? pending.sha256 : undefined);
  // Combined scope and plan approval (existing project, not large): the same decision covers G1's requirements.
  // Both digests the gate showed are checked before anything is appended, so a refused approval leaves no G1.
  if (values.gate === 'G2' && values.decision !== 'reject' && st.combinedScope(state)) {
    const shownScope = values['scope-sha256'] ?? (pending?.gate === 'G2' ? pending.scopeSha256 : undefined);
    if (shown && !shownScope) throw new Error('the combined G2 approval also covers requirements.json, but no requirements digest was shown: run the G2 gate again (or pass --scope-sha256)');
    if (shown && sha256File(artifactPath(dir, 'plan.json')) !== shown) throw new Error('artifacts/plan.json changed since the G2 gate was presented; run the gate again to review the new revision');
    if (shownScope && sha256File(artifactPath(dir, 'requirements.json')) !== shownScope) throw new Error('artifacts/requirements.json changed since the combined G2 gate was presented; run the gate again to review the new scope');
    ap.recordDecision(dir, { gate: 'G1', decision: values.decision, comments: `combined scope and plan approval at G2 (request size ${state.requestSize})${values.comment ? `: ${values.comment}` : ''}`, data: { combinedWith: 'G2' }, expectedSha256: shownScope });
  }
  const rec = ap.recordDecision(dir, { gate: values.gate, phase: values.phase, phases: phaseIds(dir), decision: values.decision, comments: values.comment, data, expectedSha256: shown });
  fs.rmSync(path.join(dir, 'pending-gate.json'), { force: true });
  if (values.decision === 'reject') {
    state.status = 'rejected';
    state.blockedReason = values.comment || `${values.gate} rejected`;
  } else {
    state.status = 'running';
    delete state.blockedReason;
    const step = `gate:${values.gate}${values.phase ? `:${values.phase}` : ''}`;
    if (values.decision === 'approve') state.steps[step] = { status: 'done', attempts: 1, updatedAt: new Date().toISOString() };
  }
  st.saveState(dir, state);
  if (values.gate === 'G2' && values.decision === 'approve') writeProjectConfig(dir);
  out(rec);
};
