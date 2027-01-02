import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import * as st from '../../core/run/state.mjs';
import * as ap from '../../core/run/approvals.mjs';
import * as budget from '../../core/budget/budget.mjs';
import { readJsonIfExists, sha256File } from '../../util/fsutil.mjs';
import * as pp from '../../core/project/project-profile.mjs';
import { runtime } from '../../hosts/index.mjs';
import { writeRunBin } from '../../core/run/run-bin.mjs';
import { sessionStart as startSession } from '../../core/setup/session-start.mjs';
import { artifactPath, effectiveOf, order, phaseIds, runCtx } from '../shared/run-context.mjs';
import { assertRequiredCompanions } from '../shared/org-config.mjs';
import { ensureEnginesFor } from '../shared/engines.mjs';
import { out, projectRoot } from '../shared/io.mjs';

/**
 * Existing-project resume: the live profile must be intact as approved (G0 approved, files as listed, no unlisted
 * file or link) and belong to the run's project. When G0 approved a new revision since the run copied the manifest,
 * copy it in (resume then treats project-profile as changed). Returns true when the manifest was replaced.
 */
function syncProfile(dir, state) {
  const integrity = pp.profileIntegrity(state.profileDir);
  const reasons = [...integrity.reasons];
  if (integrity.project && integrity.project !== state.project) reasons.push(`the profile in ${state.profileDir} belongs to project ${integrity.project}, not ${state.project}`);
  if (reasons.length) {
    throw new Error(`run ${state.runId ?? path.basename(dir)}: the project profile is no longer the approved one, so the run cannot resume:\n  - ${reasons.join('\n  - ')}\n`
      + `Present and approve the profile again (/brief2app:onboard ${state.project} --refresh, or onboard gate/approve), then resume.`);
  }
  const live = path.join(state.profileDir, pp.MANIFEST);
  const copy = artifactPath(dir, 'project-profile.json');
  if (fs.existsSync(copy) && fs.readFileSync(copy, 'utf8') === fs.readFileSync(live, 'utf8')) return false;
  fs.copyFileSync(live, copy);
  return true;
}

export const meta = {
  name: 'resume',
  usage: [
    'resume <runId> [--force-unlock]',
  ],
};

export const run = async (argv) => {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { 'force-unlock': { type: 'boolean', default: false }, session: { type: 'string' } } });
  const root = projectRoot();
  const { runId, dir } = runCtx(positionals[0]);
  assertRequiredCompanions(effectiveOf(dir)?.config, root, `run ${runId} cannot continue`);
  // Existing projects: keep the engines installed and at the plugin's pins (a plugin update may have bumped one).
  const engineSetup = st.loadState(dir).mode === 'existing' ? await ensureEnginesFor(effectiveOf(dir)?.config, `resuming run ${runId}`, { required: ['impact'] }) : null;
  st.acquireLock(dir, { session: st.sessionId(values.session), forceUnlock: values['force-unlock'], runtime: runtime().id });
  st.setActiveRun(root, runId);
  const bin = writeRunBin(dir, { projectRoot: root });
  // Existing projects: agents read the live profile, so it must still be the approved one; a newly approved
  // revision replaces the run's manifest copy, which invalidates the impact report and everything after it.
  const profileUpdated = st.loadState(dir).mode === 'existing' ? syncProfile(dir, st.loadState(dir)) : false;
  const agents = await startSession({ root, run: runId, config: effectiveOf(dir)?.config ?? null });
  const state = st.loadState(dir);
  const changed = st.changedArtifacts(dir, state);
  const reset = [];
  if (changed.length) {
    // An edited artifact invalidates its own step and everything downstream.
    const affected = new Set([...changed, ...st.downstreamOf(state, changed)]);
    const stepFor = { brief: 'intake', 'project-profile': 'intake', 'impact-report': 'impact', 'compliance-profile': 'compliance', 'compliance-plan': 'compliance', 'compliance-scope': 'compliance', 'gap-report': 'discovery', requirements: 'requirements', architecture: 'architecture', plan: 'plan' };
    // Full order: phase steps must reset even when the edit has just invalidated G2.
    const steps = order(dir, { full: true });
    const firstIdx = Math.min(...[...affected].map((a) => steps.indexOf(stepFor[a] ?? '')).filter((i) => i >= 0), steps.length);
    for (const s of steps.slice(firstIdx + 1)) if (state.steps[s]) { state.steps[s].status = 'pending'; reset.push(s); }
    for (const a of affected) if (state.artifacts[a]) {
      const abs = path.join(dir, state.artifacts[a].path);
      if (fs.existsSync(abs)) state.artifacts[a].sha256 = sha256File(abs);
    }
  }
  if (state.status === 'awaiting_approval' || state.status === 'blocked') {
    const pending = readJsonIfExists(path.join(dir, 'pending-gate.json'));
    if (pending && ap.isApproved(dir, pending.gate, { phase: pending.phase, phases: phaseIds(dir) })) {
      state.status = 'running';
      fs.rmSync(path.join(dir, 'pending-gate.json'), { force: true });
    }
  }
  if (state.status === 'blocked' && state.blockedReason === 'budget') {
    const c = budget.check(dir, { budgets: effectiveOf(dir)?.config?.budgets, overrides: state.budgetOverrides, phase: state.currentPhase });
    if (c.level !== 'stop') { state.status = 'running'; delete state.blockedReason; }
  }
  if (state.status === 'rejected') state.status = 'running';
  st.saveState(dir, state);
  out({ runId, bin, status: state.status, changedArtifacts: changed, resetSteps: reset, ...(profileUpdated ? { profileUpdated: true } : {}),
    ...(engineSetup ? { engineInstall: engineSetup.engines } : {}),
    ...([...(engineSetup?.warnings ?? []), ...agents.warnings].length ? { warnings: [...(engineSetup?.warnings ?? []), ...agents.warnings] } : {}), next: st.nextStep(st.loadState(dir), order(dir)) });
};
