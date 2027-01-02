import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as st from '../../core/run/state.mjs';
import * as ap from '../../core/run/approvals.mjs';
import { discover, fetchProfileDir } from '../../core/profiles/catalog.mjs';
import { forecast, renderPlan } from '../../core/plan/plan.mjs';
import { readJson, readJsonIfExists, writeJson, atomicWrite } from '../../util/fsutil.mjs';
import * as compliance from '../../core/compliance/compliance.mjs';
import * as pp from '../../core/project/project-profile.mjs';
import * as impact from '../../core/impact/impact.mjs';
import { runtime } from '../../hosts/index.mjs';
import { modelTable } from '../../core/budget/models.mjs';
import { UsageError } from './errors.mjs';
import { projectRoot } from './io.mjs';

export function runCtx(runId) {
  if (!runId) throw new UsageError('run id required');
  const dir = st.runDir(projectRoot(), runId);
  if (!fs.existsSync(dir)) throw new Error(`Run ${runId} not found in ${st.runsDir(projectRoot())}`);
  return { runId, dir, state: st.loadState(dir) };
}

export const artifactPath = (dir, name) => path.join(dir, 'artifacts', name);

export const effectiveOf = (dir) => readJsonIfExists(path.join(dir, 'effective-config.json'));

export function phaseIds(dir) {
  const plan = readJsonIfExists(artifactPath(dir, 'plan.json'));
  return plan ? plan.phases.map((p) => p.id) : [];
}

/** Dispatch order: phase steps only once G2 is approved. `full` always includes them (for invalidation). */
export function order(dir, { full = false } = {}) {
  const eff = effectiveOf(dir);
  const state = st.loadState(dir);
  const phases = full || ap.isApproved(dir, 'G2') ? phaseIds(dir) : [];
  return st.stepOrder(phases, { selfImprove: eff?.config?.selfImprove?.mode ?? 'on', compliance: complianceFrameworks(dir, eff).all.length > 0, mode: state.mode, size: state.requestSize });
}

/** Existing-project mode: the run's impact report, or null. */
export const impactOf = (dir) => readJsonIfExists(artifactPath(dir, 'impact-report.json'));

/** Repo names of the run's project profile (existing mode). */
export const profileRepos = (dir) => (readJsonIfExists(artifactPath(dir, 'project-profile.json'))?.repos ?? []).map((r) => r.name);

/** Fetch each profile repo's default branch (best effort), so staleness compares with the remote. */
export function fetchRepos(root, profileDir) {
  const warnings = [];
  for (const r of readJsonIfExists(path.join(profileDir, pp.MANIFEST))?.repos ?? []) {
    try {
      execFileSync('git', ['-C', path.resolve(root, r.path), 'fetch', '--quiet', 'origin', r.defaultBranch], { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
      warnings.push(`fetch ${r.name}: ${String(err.stderr || err.message).trim().split('\n')[0]}`);
    }
  }
  return warnings;
}

/** Frameworks the run must decide: org config, brief and compliance profile. */
export function complianceFrameworks(dir, eff = effectiveOf(dir)) {
  const brief = readJsonIfExists(artifactPath(dir, 'brief.json'));
  const profile = readJsonIfExists(artifactPath(dir, 'compliance-profile.json'));
  return compliance.frameworksFor({ config: eff?.config, brief, profile });
}

/** The single profile catalog for a config: managed, org extensions, project, user, built-in. */
export async function profileCatalog(eff) {
  const root = projectRoot();
  const ref = eff?.config?.extensions?.agentProfiles;
  const extensionDir = ref ? await fetchProfileDir(ref, { projectRoot: root }) : undefined;
  return discover({ projectRoot: root, extensionDir });
}

/** Model per role: agents.models[role], then agents.tiers[modelTier], then the profile's model (lib/core/budget/models.mjs). */
export function roleModels(eff, { profiles }) {
  const { models = {}, tiers = {} } = eff?.config?.agents || {};
  const rt = runtime();
  return Object.fromEntries(modelTable({ profiles, models, tiers, modelFor: rt.modelFor }).map((r) => [r.role, r.model]));
}

/** Render plan.md from the current plan.json (deterministic). Returns the forecast. */
export function renderPlanFile(dir, catalog) {
  const eff = effectiveOf(dir);
  const plan = readJson(artifactPath(dir, 'plan.json'));
  const f = forecast(plan, roleModels(eff, catalog));
  const existing = st.loadState(dir).mode === 'existing';
  const md = renderPlan({ plan, requirements: readJsonIfExists(artifactPath(dir, 'requirements.json')), architecture: readJsonIfExists(artifactPath(dir, 'architecture.json')), effective: eff, forecastResult: f, budgets: eff?.config?.budgets,
    ...(existing ? { impact: impactOf(dir), humanPrs: readJsonIfExists(artifactPath(dir, 'human-prs.json')) } : {}) });
  atomicWrite(artifactPath(dir, 'plan.md'), md);
  return f;
}

/** The profile repo a directory is (by its workspace path), else the folder name. */
export function repoNameOf(dir, repoDir) {
  const root = projectRoot();
  const manifest = readJsonIfExists(artifactPath(dir, 'project-profile.json'));
  const hit = manifest?.repos.find((r) => path.resolve(root, r.path) === path.resolve(repoDir));
  return hit?.name ?? path.basename(path.resolve(repoDir));
}

/**
 * Compare a diff with the impact report (existing mode only): files outside the predicted impact. Each check is
 * appended to artifacts/impact-drift.json, so the report the gates approved stays unchanged. Null in new mode.
 */
export function impactDrift(dir, { repo, repoName, changedFiles, where }) {
  const report = st.loadState(dir).mode === 'existing' ? impactOf(dir) : null;
  if (!report) return null;
  const name = repoName || repoNameOf(dir, repo);
  const outside = impact.outsideImpact(report, name, changedFiles);
  const file = artifactPath(dir, 'impact-drift.json');
  const log = readJsonIfExists(file) ?? { checks: [] };
  log.checks.push({ at: new Date().toISOString(), where, repo: name, changed: changedFiles.length, outside });
  writeJson(file, log);
  return { repo: name, outside };
}
