import fs from 'node:fs';
import path from 'node:path';
import { validate } from '../../util/validate.mjs';
import * as st from '../../core/run/state.mjs';
import * as ap from '../../core/run/approvals.mjs';
import { checkPlan } from '../../core/plan/plan.mjs';
import { checkGapMusts } from '../../core/plan/gaps.mjs';
import { readJsonIfExists } from '../../util/fsutil.mjs';
import * as compliance from '../../core/compliance/compliance.mjs';
import * as impact from '../../core/impact/impact.mjs';
import { UsageError } from './errors.mjs';
import { artifactPath, complianceFrameworks, effectiveOf, impactOf, phaseIds, profileCatalog, renderPlanFile } from './run-context.mjs';

/** G3 needs a phase; every other gate refuses one. */
export function checkGatePhase(gate, phase) {
  if (gate === 'G3' && !phase) throw new UsageError('G3 needs --phase');
  if (gate !== 'G3' && phase) throw new UsageError(`--phase is only valid for G3, not ${gate}`);
}

/** The scope checks of G1 (also run at a combined G2): requirements, gap musts, compliance, and in existing mode one regression check per flow at risk. */
export function scopeChecks(dir) {
  const errs = [];
  const req = readJsonIfExists(artifactPath(dir, 'requirements.json'));
  const gap = readJsonIfExists(artifactPath(dir, 'gap-report.json'));
  if (!req) errs.push('requirements.json missing');
  else {
    const v = validate('requirements.schema.json', req);
    if (!v.valid) errs.push(...v.errors);
    if (gap) errs.push(...checkGapMusts(gap, req));
  }
  if (st.loadState(dir).mode === 'existing') {
    const report = impactOf(dir);
    if (!report) errs.push('impact-report.json missing (step impact)');
    else if (req) errs.push(...impact.regressionErrors(report, req));
  }
  errs.push(...compliance.gateErrors(dir, 'G1', { config: effectiveOf(dir)?.config }));
  return errs;
}

export async function gateChecks(dir, gate, phase) {
  const errs = [];
  const state = st.loadState(dir);
  if (gate === 'G1') {
    if (st.combinedScope(state)) errs.push(`request size ${state.requestSize}: scope is approved with the plan at G2 (no separate G1)`);
    errs.push(...scopeChecks(dir));
  }
  if (gate === 'G2') {
    let catalog;
    const plan = readJsonIfExists(artifactPath(dir, 'plan.json'));
    if (!plan) errs.push('plan.json missing');
    else {
      catalog = await profileCatalog(effectiveOf(dir));
      errs.push(...checkPlan(plan, { requirements: readJsonIfExists(artifactPath(dir, 'requirements.json')), roles: Object.keys(catalog.profiles) }));
      const report = state.mode === 'existing' ? impactOf(dir) : null;
      if (report) errs.push(...impact.planErrors(report, plan, { size: state.requestSize }));
    }
    if (plan && !errs.length) renderPlanFile(dir, catalog); // plan.md always reflects the plan being approved
    if (st.combinedScope(state)) errs.push(...scopeChecks(dir)); // one combined scope and plan approval
    else {
      const up = ap.explain(dir, 'G1');
      if (!up.approved) errs.push(`G1 not valid: ${up.reason}`);
    }
    if (complianceFrameworks(dir).all.length) {
      catalog ??= await profileCatalog(effectiveOf(dir));
      errs.push(...compliance.gateErrors(dir, 'G2', { config: effectiveOf(dir)?.config, profiles: Object.keys(catalog.profiles) }));
    }
  }
  if (gate === 'G3') {
    const qa = readJsonIfExists(artifactPath(dir, `phase-${phase}/qa-report.json`));
    const v = qa && validate('qa-report.schema.json', qa);
    if (!qa) errs.push(`qa-report.json missing for ${phase}`);
    else if (!v.valid) errs.push(...v.errors.map((e) => `qa-report.json: ${e}`));
    // Derived from the contents, not just the top-level flag.
    else if (!qa.passed || !qa.checks.length || !qa.checks.every((c) => c.passed) || !(qa.exitCriteria || []).every((c) => c.met)) errs.push(`QA for ${phase} has not passed`);
    // observability review is optional (a run may override that profile away), but its blocking findings count.
    // ux-reviewer findings are required when the phase changed UI files (review-scope.json; without it, when the run
    // has a ux-spec), and must match the schema before their blocking findings count.
    const scope = readJsonIfExists(artifactPath(dir, `phase-${phase}/review-scope.json`));
    const uxRequired = scope ? scope.uiChanged === true : fs.existsSync(artifactPath(dir, 'ux-spec.md'));
    for (const r of ['code-reviewer', 'security-reviewer', 'observability']) {
      const f = readJsonIfExists(artifactPath(dir, `phase-${phase}/review-findings-${r}.json`));
      if (!f) {
        if (r !== 'observability') errs.push(`${r} findings missing for ${phase}`);
        continue;
      }
      if (f.findings.some((x) => x.severity === 'blocking')) errs.push(`${r} has blocking findings for ${phase}`);
    }
    // UX findings: the phase review's file and, in the continuous flow, one PR-mode file per UI task
    // (review-findings-ux-reviewer-<task-id>.json). All present files must be valid and non-blocking.
    // - A phase scope with UI changes needs this round's phase file (review-scope removed the old one).
    // - Without a scope, any UX file satisfies a run with a UX spec, and every tracked PR marked
    //   uxReviewPhase = <phase> needs its own task file.
    // - A task whose tracked PRs were all closed without merge (dropped) no longer counts.
    const phaseDir = artifactPath(dir, `phase-${phase}`);
    const phaseUx = 'review-findings-ux-reviewer.json';
    const taskOf = (n) => /^review-findings-ux-reviewer-([A-Za-z0-9._-]+)\.json$/.exec(n)?.[1];
    const tracked = Object.values(readJsonIfExists(artifactPath(dir, 'pr-tracker.json'))?.prs || {});
    const prsOf = (taskId) => tracked.filter((p) => p.taskId === taskId);
    const dropped = (taskId) => prsOf(taskId).length > 0 && prsOf(taskId).every((p) => String(p.state).toLowerCase() === 'closed');
    const names = fs.existsSync(phaseDir) ? fs.readdirSync(phaseDir) : [];
    const uxNames = names.filter((n) => n === phaseUx || (taskOf(n) && !dropped(taskOf(n)))).sort();
    if (scope?.uiChanged === true && !names.includes(phaseUx)) errs.push(`ux-reviewer findings missing for ${phase} (UI files changed; re-run parallel-review)`);
    else if (uxRequired && uxNames.length === 0) errs.push(`ux-reviewer findings missing for ${phase} (UI files changed; re-run parallel-review)`);
    const needed = [...new Set(tracked.filter((p) => p.uxReviewPhase === phase && p.taskId && !dropped(p.taskId)).map((p) => p.taskId))].sort();
    for (const t of needed) if (!names.includes(`review-findings-ux-reviewer-${t}.json`)) errs.push(`ux-reviewer findings missing for ${phase} task ${t} (run ux-reviewer in PR mode on its PR)`);
    for (const name of uxNames) {
      const f = readJsonIfExists(path.join(phaseDir, name));
      const v = f ? validate('review-findings.schema.json', f) : { valid: false, errors: ['not valid JSON'] };
      if (!v.valid) { errs.push(...v.errors.map((e) => `${name}: ${e}`)); continue; }
      if (f.findings.some((x) => x.severity === 'blocking')) errs.push(`ux-reviewer has blocking findings for ${phase} (${name})`);
    }
    errs.push(...compliance.gateErrors(dir, 'G3', { config: effectiveOf(dir)?.config, phase, dropped }));
  }
  if (gate === 'G4') {
    for (const p of phaseIds(dir)) if (!ap.isApproved(dir, 'G3', { phase: p })) errs.push(`phase ${p} not accepted (G3)`);
    errs.push(...compliance.gateErrors(dir, 'G4', { config: effectiveOf(dir)?.config }));
  }
  if (!fs.existsSync(path.join(dir, ap.gateArtifact(gate, phase)))) errs.push(`${ap.gateArtifact(gate, phase)} missing`);
  return errs;
}
