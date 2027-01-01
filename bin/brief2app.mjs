#!/usr/bin/env node
// brief2app CLI. Deterministic operations used by the skills (and by humans in headless mode).
// Every command prints JSON to stdout on success and a readable error to stderr (exit 1) on failure.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { PLUGIN_ROOT, packageInfo, pluginVersion } from '../lib/core/setup/deps.mjs';
import { validate, assertValid, schemaNames } from '../lib/util/validate.mjs';
import { resolveConfig, parseYamlSafe, validateLayer, migrate, ConfigError, loadRefText, parseRef, ORG_LAYERS, findOrgSource } from '../lib/core/config/resolve.mjs';
import * as orgMemory from '../lib/core/config/org-memory.mjs';
import * as st from '../lib/core/run/state.mjs';
import * as ap from '../lib/core/run/approvals.mjs';
import * as budget from '../lib/core/budget/budget.mjs';
import { discover, checkProfile, fetchProfileDir } from '../lib/core/profiles/catalog.mjs';
import { checkPlan, parallelBatches, forecast, renderPlan } from '../lib/core/plan/plan.mjs';
import { normalize, applyDecisions, checkGapMusts } from '../lib/core/plan/gaps.mjs';
import { readJson, readJsonIfExists, writeJson, atomicWrite, logEvent, sha256File } from '../lib/util/fsutil.mjs';
import { precheck, findSecrets, diffPaths, SENSITIVE_PATHS } from '../lib/core/improve/redact.mjs';
import { resolveTarget, checkForkRepository, readManifest } from '../lib/core/improve/improve-target.mjs';
import { detectCredentials, preflight } from '../lib/core/delivery/gh-auth.mjs';
import * as improve from '../lib/core/improve/improve.mjs';
import * as parallelism from '../lib/core/plan/parallelism.mjs';
import * as ports from '../lib/core/delivery/ports.mjs';
import * as prWatch from '../lib/core/delivery/pr-watch.mjs';
import * as prDigest from '../lib/core/delivery/pr-digest.mjs';
import * as prThreads from '../lib/core/delivery/pr-threads.mjs';
import * as proofPublish from '../lib/core/proof/proof-publish.mjs';
import * as proofCapture from '../lib/core/proof/proof-capture.mjs';
import { enableProof, proofConfig } from '../lib/core/proof/proof.mjs';
import { PROOF_TYPES, reportTemplate } from '../lib/core/proof/proof-report.mjs';
import * as agentHealth from '../lib/core/delivery/agent-health.mjs';
import { isUiFile } from '../lib/core/proof/ui-files.mjs';
import * as compliance from '../lib/core/compliance/compliance.mjs';
import * as sarif from '../lib/core/compliance/sarif-map.mjs';
import { companionWarnings, companionStatus, requiredCompanionsProblem } from '../lib/core/setup/companions.mjs';
import * as pp from '../lib/core/project/project-profile.mjs';
import * as impact from '../lib/core/impact/impact.mjs';
import { repoFacts } from '../lib/core/project/repo-facts.mjs';
import { buildSystemIndex } from '../lib/core/project/system-index.mjs';
import * as workspaceLib from '../lib/core/project/workspace.mjs';
import * as repoLinksLib from '../lib/core/project/repo-links.mjs';
import * as orgProposal from '../lib/core/improve/org-proposal.mjs';
import { analyzeImpact } from '../lib/core/impact/impact-analyze.mjs';
import { affected as affectedSet, ciEvidence } from '../lib/core/impact/affected.mjs';
import * as retroMetrics from '../lib/core/improve/retro-metrics.mjs';
import * as engines from '../lib/infra/engines/index.mjs';
import * as engineInstall from '../lib/infra/engines/install.mjs';
import { ENGINE_ENV } from '../lib/infra/tools.mjs';
import * as adr from '../lib/core/project/adr.mjs';
import { dataDirs, hosts, runtime, RUNTIMES, sharedDataDir } from '../lib/hosts/index.mjs';
import { unsupported as unsupportedIn } from '../lib/hosts/neutral/adapter.mjs';
import { writeRunBin } from '../lib/core/run/run-bin.mjs';
import { ensureDeps } from '../lib/infra/deps-install.mjs';
import * as opencodeInstall from '../lib/hosts/opencode/install.mjs';
import * as registry from '../lib/core/delivery/agents-registry.mjs';
import * as agentSync from '../lib/core/profiles/agent-sync.mjs';
import * as runtimesSync from '../lib/core/setup/runtimes-sync.mjs';
import { sessionStart as startSession, warningLines as sessionWarnings } from '../lib/core/setup/session-start.mjs';
import * as setup from '../lib/core/setup/setup-migrate.mjs';
import * as lessons from '../lib/core/delivery/lessons.mjs';
import * as lane from '../lib/core/profiles/agent-lane.mjs';
import { DEFAULT_TIERS, MODEL_TIERS, modelTable } from '../lib/core/budget/models.mjs';
import { selectSources, telemetryEnvFor } from '../lib/core/cost/index.mjs';
import { headersEnvName, shellLines } from '../lib/core/cost/otlp.mjs';
import { buildReport, reportFile } from '../lib/core/cost/report.mjs';

class UsageError extends Error {}

const out = (obj) => process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
// The runtime adapter reads B2A_PROJECT_DIR first (set by the run's R/bin/b2a wrapper), so the CLI finds the run from any working directory.
const projectRoot = () => runtime().projectRoot();

function runCtx(runId) {
  if (!runId) throw new UsageError('run id required');
  const dir = st.runDir(projectRoot(), runId);
  if (!fs.existsSync(dir)) throw new Error(`Run ${runId} not found in ${st.runsDir(projectRoot())}`);
  return { runId, dir, state: st.loadState(dir) };
}

const artifactPath = (dir, name) => path.join(dir, 'artifacts', name);
const effectiveOf = (dir) => readJsonIfExists(path.join(dir, 'effective-config.json'));

function phaseIds(dir) {
  const plan = readJsonIfExists(artifactPath(dir, 'plan.json'));
  return plan ? plan.phases.map((p) => p.id) : [];
}

/** Dispatch order: phase steps only once G2 is approved. `full` always includes them (for invalidation). */
function order(dir, { full = false } = {}) {
  const eff = effectiveOf(dir);
  const state = st.loadState(dir);
  const phases = full || ap.isApproved(dir, 'G2') ? phaseIds(dir) : [];
  return st.stepOrder(phases, { selfImprove: eff?.config?.selfImprove?.mode ?? 'on', compliance: complianceFrameworks(dir, eff).all.length > 0, mode: state.mode, size: state.requestSize });
}

/** Existing-project mode: the run's impact report, or null. */
const impactOf = (dir) => readJsonIfExists(artifactPath(dir, 'impact-report.json'));

/** Repo names of the run's project profile (existing mode). */
const profileRepos = (dir) => (readJsonIfExists(artifactPath(dir, 'project-profile.json'))?.repos ?? []).map((r) => r.name);

/** Fetch each profile repo's default branch (best effort), so staleness compares with the remote. */
function fetchRepos(root, profileDir) {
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
function complianceFrameworks(dir, eff = effectiveOf(dir)) {
  const brief = readJsonIfExists(artifactPath(dir, 'brief.json'));
  const profile = readJsonIfExists(artifactPath(dir, 'compliance-profile.json'));
  return compliance.frameworksFor({ config: eff?.config, brief, profile });
}

/** The single profile catalog for a config: managed, org extensions, project, user, built-in. */
async function profileCatalog(eff) {
  const root = projectRoot();
  const ref = eff?.config?.extensions?.agentProfiles;
  const extensionDir = ref ? await fetchProfileDir(ref, { projectRoot: root }) : undefined;
  return discover({ projectRoot: root, extensionDir });
}

/** Model per role: agents.models[role], then agents.tiers[modelTier], then the profile's model (lib/core/budget/models.mjs). */
function roleModels(eff, { profiles }) {
  const { models = {}, tiers = {} } = eff?.config?.agents || {};
  const rt = runtime();
  return Object.fromEntries(modelTable({ profiles, models, tiers, modelFor: rt.modelFor }).map((r) => [r.role, r.model]));
}

/** A plugin profile names its model tier, and its Claude `model` is the built-in model of that tier (one default). */
function tierErrors(profile, file) {
  const tier = profile.x.modelTier;
  if (!tier) return [`${file}: x-brief2app.modelTier is required for plugin profiles (${MODEL_TIERS.join('|')})`];
  const want = DEFAULT_TIERS[tier];
  return profile.frontmatter.model === want ? [] : [`${file}: model "${profile.frontmatter.model}" must be "${want}", the built-in model of modelTier ${tier}`];
}

/** Session that identifies the caller, or undefined when it did not say (then ownership is not checked). */
const callerSession = (explicit) => runtime().sessionId(explicit);

/** G3 needs a phase; every other gate refuses one. */
function checkGatePhase(gate, phase) {
  if (gate === 'G3' && !phase) throw new UsageError('G3 needs --phase');
  if (gate !== 'G3' && phase) throw new UsageError(`--phase is only valid for G3, not ${gate}`);
}

// ---------------------------------------------------------------- commands

/** The preflight note for companions that are missing or could not be detected (never reported as installed). */
function companionNote({ missing, unknown }) {
  const parts = [];
  if (missing.length) parts.push('ask the human to install the missing companion plugins (or continue without them); after installing, start a new session and run the same onboard command: it resumes');
  if (unknown.length) parts.push(`could not tell whether ${unknown.join(' and ')} ${unknown.length > 1 ? 'are' : 'is'} installed: tell the human it is unknown, never say it is installed`);
  return parts.length ? parts.join('. ') : 'nothing to install first';
}

/**
 * Keep an org config the person gave with `--org-config` for the workspace's later commands in either CLI
 * (lib/core/config/org-memory.mjs), once it has loaded. Returns `{ ref, rememberedAt }` or null (no flag, or it did not load).
 */
function rememberOrgFlag(root, flag, effective) {
  if (!flag?.trim() || !effective.sources.some((x) => x.layer === 'flag' && x.sha256)) return null;
  const entry = orgMemory.remember(root, parseRef(flag, root), { runtime: runtime().id });
  if (entry) st.ensureGitignore(root);
  return entry;
}

/** Refuse when the org config requires a companion plugin (companions.<name>: require) that is not detected as installed. */
function assertRequiredCompanions(config, root, surface) {
  const problem = requiredCompanionsProblem(config, runtime(), process.env, root);
  if (problem) throw new Error(`${surface}: ${problem}`);
}

const commands = {};

commands['init-run'] = async (argv) => {
  const { values } = parseArgs({ args: argv, options: {
    brief: { type: 'string' }, 'org-config': { type: 'string' }, 'user-org-config': { type: 'string' }, 'user-self-improve': { type: 'string' },
    headless: { type: 'boolean', default: false }, title: { type: 'string' }, session: { type: 'string' },
    project: { type: 'string' }, 'profile-dir': { type: 'string' }, fetch: { type: 'boolean', default: false },
  } });
  if (!values.brief) throw new UsageError('init-run --brief <file> is required');
  if (values['profile-dir'] && !values.project) throw new UsageError('--profile-dir needs --project');
  const root = projectRoot();
  const assertNoActiveRun = () => {
    const active = st.getActiveRun(root);
    if (active && fs.existsSync(st.runDir(root, active))) {
      const s = st.loadState(st.runDir(root, active));
      if (!['done', 'rejected', 'failed'].includes(s.status)) throw new Error(`Run ${active} is still active (${s.status}). Resume it with --resume ${active}, or finish it first.`);
    }
  };
  assertNoActiveRun(); // fail fast before resolving config
  const briefFile = path.resolve(root, values.brief);
  const text = fs.readFileSync(briefFile, 'utf8');
  let preferences;
  let briefCompliance;
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) ({ preferences, compliance: briefCompliance } = parseYamlSafe(fm[1], 'brief frontmatter'));
  const title = values.title || (text.match(/^#\s+(.+)$/m)?.[1] ?? path.basename(briefFile).replace(/\.[^.]+$/, ''));
  const brief = assertValid('brief.schema.json', { title: title.slice(0, 200), text, source: path.relative(root, briefFile), ...(preferences ? { preferences } : {}), ...(briefCompliance ? { compliance: briefCompliance } : {}), version: 1 }, 'brief');
  const effective = await resolveConfig({ projectRoot: root, flag: values['org-config'], userConfigPath: values['user-org-config'], userSelfImprove: values['user-self-improve'], briefPreferences: preferences });
  assertValid('effective-config.schema.json', effective, 'effective-config');
  const rememberedOrg = rememberOrgFlag(root, values['org-config'], effective);
  assertRequiredCompanions(effective.config, root, 'no new run');
  const setupGate = await setup.gate({ root, config: effective.config });
  if (setupGate.why) throw new Error(`no new run: ${setupGate.why}`);
  // Existing-project mode: only with an approved, current project profile (G0); otherwise refresh it first.
  const existing = values.project ? existingProfile(root, values, effective.config) : null;
  // Existing projects use the engines (impact analyze needs codegraph): install them first, before the run exists.
  const engineSetup = existing ? await ensureEnginesFor(effective.config, 'an existing-project run (init-run --project)', { required: ['impact'] }) : null;
  const { runId, dir } = st.withProjectLock(root, () => {
    assertNoActiveRun(); // recheck under the lock
    const run = st.createRun(root, { headless: values.headless, activate: false });
    try {
      writeJson(artifactPath(run.dir, 'brief.json'), brief);
      writeJson(path.join(run.dir, 'effective-config.json'), effective);
      st.recordArtifact(run.dir, 'brief', 'artifacts/brief.json');
      st.recordArtifact(run.dir, 'effective-config', 'effective-config.json');
      if (existing) {
        const s = st.loadState(run.dir);
        st.saveState(run.dir, Object.assign(s, { mode: 'existing', project: existing.project, profileDir: existing.profileDir }));
        fs.copyFileSync(path.join(existing.profileDir, pp.MANIFEST), artifactPath(run.dir, 'project-profile.json'));
        st.recordArtifact(run.dir, 'project-profile', 'artifacts/project-profile.json');
        // The org's frameworks apply by default: the officer starts from the profile's app facts.
        const cp = path.join(existing.profileDir, 'compliance-profile.json');
        if (fs.existsSync(cp)) {
          fs.copyFileSync(cp, artifactPath(run.dir, 'compliance-profile.json'));
          st.recordArtifact(run.dir, 'compliance-profile', 'artifacts/compliance-profile.json', { dependsOn: ['brief', 'effective-config'] });
          existing.complianceProfile = 'copied from the project profile';
        } else {
          // Onboarding had no frameworks, so it wrote no compliance profile: a framework added since (org config
          // or the brief's extraFrameworks) needs the app facts collected with the questionnaire first.
          existing.complianceProfile = 'none in the project profile: when the compliance step runs, collect the app facts with the questionnaire';
        }
      }
      st.acquireLock(run.dir, { session: st.sessionId(values.session), runtime: runtime().id });
      writeRunBin(run.dir, { projectRoot: root });
      st.updateStep(run.dir, 'intake', 'done');
    } catch (err) {
      fs.rmSync(run.dir, { recursive: true, force: true });
      throw err;
    }
    st.setActiveRun(root, run.runId); // publish only once intake is complete
    return run;
  });
  logEvent(path.join(dir, 'logs'), { runId, stage: 'intake', role: 'orchestrator', event: 'run-created', sources: effective.sources.map((s) => s.layer) });
  const agents = await startSession({ root, run: runId, config: effective.config, gate: setupGate, surface: 'init-run' });
  out({ runId, runDir: dir, bin: path.join(dir, 'bin', 'b2a'), conflicts: effective.conflicts, warnings: [...effective.warnings, ...(existing?.warnings ?? []), ...(engineSetup?.warnings ?? []), ...companionWarnings(effective.config, runtime(), process.env, root), ...agents.warnings], next: st.nextStep(st.loadState(dir), order(dir)),
    ...(rememberedOrg ? { orgConfigRemembered: rememberedOrg.ref } : {}),
    ...(existing ? { mode: 'existing', project: existing.project, profileDir: existing.profileDir, reposMoved: existing.moved, complianceProfile: existing.complianceProfile, engineInstall: engineSetup.engines } : {}) });
};

/** init-run --project: the approved, current profile, or an error with the reasons and how to refresh it. */
function existingProfile(root, values, config) {
  const project = pp.assertProjectName(values.project);
  let onboardingDir;
  try { onboardingDir = pp.loadOnboarding(root, project).profileDir; } catch { /* a profile from the org knowledge repo */ }
  const profileDir = pp.profileDirFor(root, project, { explicit: values['profile-dir'] || onboardingDir, config });
  const warnings = values.fetch ? fetchRepos(root, profileDir) : [];
  const status = pp.profileStatus(profileDir, { workspace: root, expectedRepos: config.projects?.[project]?.repos ?? [] });
  // A profile folder of another project (projects can share repos) is never accepted under this project's name.
  if (status.project && status.project !== project) {
    throw new Error(`project ${project}: the profile in ${profileDir} is the approved profile of project ${status.project}, not ${project}; pass the profile folder of ${project} (--profile-dir) or onboard it first`);
  }
  if (!status.current) {
    throw new Error(`project ${project}: the project profile is not approved and current, so brief2app cannot run in existing-project mode:\n  - ${status.reasons.join('\n  - ')}\n`
      + `Refresh it with /brief2app:onboard ${project} --refresh (re-reads only the stale or new repos, then G0), or onboard it first.`);
  }
  return { project, profileDir, moved: status.moved, warnings };
}

commands.resume = async (argv) => {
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

commands.next = async ([runId]) => {
  const { dir, state } = runCtx(runId);
  const steps = order(dir);
  const step = st.nextStep(state, steps);
  const g2 = ap.isApproved(dir, 'G2');
  out({ runId, status: state.status, blockedReason: state.blockedReason, step, g2Approved: g2,
    ...(state.mode === 'existing' ? { mode: 'existing', requestSize: state.requestSize ?? null, combinedScope: st.combinedScope(state) } : {}),
    steps: steps.map((s) => ({ step: s, status: state.steps[s]?.status ?? 'pending' })) });
};

commands.step = async ([runId, step, status, ...rest]) => {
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

commands['record-artifact'] = async ([runId, name, rel, ...rest]) => {
  const { dir } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { 'depends-on': { type: 'string' }, schema: { type: 'string' } } });
  if (values.schema) assertValid(values.schema, readJson(path.join(dir, rel)), rel);
  const s = st.recordArtifact(dir, name, rel, { dependsOn: values['depends-on'] ? values['depends-on'].split(',') : [] });
  out({ runId, artifact: name, ...s.artifacts[name] });
};

commands.validate = async ([schema, file]) => {
  if (!schema || !file) throw new UsageError('validate <schema.json> <file>');
  const data = file.endsWith('.yaml') || file.endsWith('.yml') ? parseYamlSafe(fs.readFileSync(file, 'utf8'), file) : readJson(file);
  const r = validate(schema.endsWith('.schema.json') ? schema : `${schema}.schema.json`, data);
  out(r);
  if (!r.valid) process.exitCode = 1;
};

// ---- discovery / G1

commands.gaps = async ([action, runId, ...rest]) => {
  const { dir } = runCtx(runId);
  const file = artifactPath(dir, 'gap-report.json');
  const report = assertValid('gap-report.schema.json', readJson(file), 'gap-report.json');
  if (action === 'normalize') {
    const max = effectiveOf(dir)?.config?.discovery?.maxItems ?? Infinity;
    const { dropped, ...norm } = normalize(report, { maxItems: max });
    writeJson(file, assertValid('gap-report.schema.json', norm));
    st.recordArtifact(dir, 'gap-report', 'artifacts/gap-report.json', { dependsOn: ['brief'] });
    out({ items: norm.items.length, dropped, unverified: norm.items.filter((i) => i.verification !== 'verified').length });
  } else if (action === 'apply') {
    const { values } = parseArgs({ args: rest, options: { accept: { type: 'string', default: '' }, reject: { type: 'string', default: '' } } });
    const split = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
    const reqFile = artifactPath(dir, 'requirements.json');
    const r = applyDecisions(report, readJson(reqFile), { accepted: split(values.accept), rejected: split(values.reject) });
    writeJson(file, assertValid('gap-report.schema.json', r.report));
    writeJson(reqFile, assertValid('requirements.schema.json', r.requirements));
    st.recordArtifact(dir, 'gap-report', 'artifacts/gap-report.json', { dependsOn: ['brief'] });
    st.recordArtifact(dir, 'requirements', 'artifacts/requirements.json', { dependsOn: ['gap-report'] });
    // The human's own G1 scope decisions edit requirements.json; keep the presented G1 digest in step.
    const pendingFile = path.join(dir, 'pending-gate.json');
    const pending = readJsonIfExists(pendingFile);
    if (pending?.gate === 'G1') writeJson(pendingFile, { ...pending, sha256: sha256File(reqFile) });
    out({ accepted: split(values.accept), rejected: split(values.reject), requirements: r.requirements.requirements.length });
  } else if (action === 'list') {
    out(report.items.map(({ id, title, source, confidence, skepticVerdict, verification, recommendedPriority, humanDecision }) => ({ id, title, source, confidence, skepticVerdict, verification, recommendedPriority, humanDecision })));
  } else throw new UsageError('gaps normalize|apply|list <runId>');
};

// ---- plan / G2

commands.plan = async ([action, runId, ...rest]) => {
  const { dir } = runCtx(runId);
  const eff = effectiveOf(dir);
  const plan = assertValid('plan.schema.json', readJson(artifactPath(dir, 'plan.json')), 'plan.json');
  const requirements = readJsonIfExists(artifactPath(dir, 'requirements.json'));
  if (action === 'check' || action === 'render') {
    const catalog = await profileCatalog(eff);
    const errors = checkPlan(plan, { requirements, roles: Object.keys(catalog.profiles) });
    if (action === 'check') {
      out({ valid: !errors.length, errors });
      if (errors.length) process.exitCode = 1;
      return;
    }
    if (errors.length) throw new Error(`plan.json fails checks:\n  - ${errors.join('\n  - ')}`);
    const f = renderPlanFile(dir, catalog);
    st.recordArtifact(dir, 'plan', 'artifacts/plan.json', { dependsOn: ['requirements', 'architecture'] });
    out({ planMd: artifactPath(dir, 'plan.md'), forecast: f });
  } else if (action === 'batches') {
    const phase = plan.phases.find((p) => p.id === rest[0]);
    if (!phase) throw new UsageError(`plan batches <runId> <phaseId>; phases: ${plan.phases.map((p) => p.id).join(', ')}`);
    out({ phase: phase.id, batches: parallelBatches(phase.tasks, eff?.config?.budgets?.maxParallelDevelopers ?? 4), roles: Object.fromEntries(phase.tasks.map((t) => [t.id, t.ownerRole])) });
  } else throw new UsageError('plan check|render|batches <runId>');
};

/** Render plan.md from the current plan.json (deterministic). Returns the forecast. */
function renderPlanFile(dir, catalog) {
  const eff = effectiveOf(dir);
  const plan = readJson(artifactPath(dir, 'plan.json'));
  const f = forecast(plan, roleModels(eff, catalog));
  const existing = st.loadState(dir).mode === 'existing';
  const md = renderPlan({ plan, requirements: readJsonIfExists(artifactPath(dir, 'requirements.json')), architecture: readJsonIfExists(artifactPath(dir, 'architecture.json')), effective: eff, forecastResult: f, budgets: eff?.config?.budgets,
    ...(existing ? { impact: impactOf(dir), humanPrs: readJsonIfExists(artifactPath(dir, 'human-prs.json')) } : {}) });
  atomicWrite(artifactPath(dir, 'plan.md'), md);
  return f;
}

// ---- gates

/** The scope checks of G1 (also run at a combined G2): requirements, gap musts, compliance, and in existing mode one regression check per flow at risk. */
function scopeChecks(dir) {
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

async function gateChecks(dir, gate, phase) {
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

commands.gate = async ([runId, gate, ...rest]) => {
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

commands.approve = async ([runId, ...rest]) => {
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

// ---- parallelism

commands.parallelism = async ([runId, ...rest]) => {
  const { dir } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { running: { type: 'string' }, 'sample-ms': { type: 'string', default: '1000' } } });
  const running = Number(values.running);
  if (!Number.isInteger(running) || running < 0) throw new UsageError('parallelism <runId> --running <number of developers running now>');
  const cfg = parallelism.settings(effectiveOf(dir)?.config?.budgets);
  const file = artifactPath(dir, 'parallelism.json');
  const prev = readJsonIfExists(file);
  const load = await parallelism.sample(Number(values['sample-ms']));
  const d = parallelism.decide({ ...load, running, highSince: prev?.highSince ? Date.parse(prev.highSince) : null, cfg });
  const disk = parallelism.disk(projectRoot());
  const result = { ...load, running, ...d, highSince: d.highSince ? new Date(d.highSince).toISOString() : null, disk, warnings: disk.warning ? [disk.warning] : [], settings: cfg, checkedAt: new Date().toISOString() };
  writeJson(file, result);
  out(result);
};

// ---- review scope: which files a phase review round covers, and whether it is a UI round

commands['review-scope'] = async ([runId, ...rest]) => {
  const { dir } = runCtx(runId);
  const usage = 'review-scope <runId> --phase P1 --base <pre-phase base> --branch <phase branch> [--repo <dir>]';
  const { values } = parseArgs({ args: rest, options: { phase: { type: 'string' }, base: { type: 'string' }, branch: { type: 'string' }, repo: { type: 'string' } } });
  if (!values.phase || !values.base || !values.branch) throw new UsageError(usage);
  if (!/^[A-Za-z0-9_.-]+$/.test(values.phase) || values.phase.includes('..') || [values.base, values.branch].some((r) => r.startsWith('-'))) throw new UsageError(usage);
  const repo = path.resolve(values.repo || projectRoot());
  // --no-renames: a renamed UI file counts by its old path too; -z: unquoted, NUL-separated names (non-ASCII paths).
  const changedFiles = execFileSync('git', ['-C', repo, 'diff', '--name-only', '--no-renames', '-z', `${values.base}...${values.branch}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter(Boolean);
  const uiFiles = changedFiles.filter(isUiFile);
  const uiChanged = uiFiles.length > 0;
  // Existing projects: files outside the predicted impact are flagged for the code reviewer and recorded as drift.
  const drift = impactDrift(dir, { repo, changedFiles, where: `phase ${values.phase}` });
  writeJson(artifactPath(dir, `phase-${values.phase}/review-scope.json`), { phase: values.phase, base: values.base, branch: values.branch, uiChanged, uiFiles, changedFiles, ...(drift ? { outsideImpact: drift.outside } : {}) });
  // Each round starts clean: a UI round needs a fresh ux review, a non-UI round has no UX findings.
  const ux = artifactPath(dir, `phase-${values.phase}/review-findings-ux-reviewer.json`);
  if (uiChanged) fs.rmSync(ux, { force: true });
  else writeJson(ux, { phase: values.phase, reviewer: 'ux-reviewer', findings: [] });
  // Compliance domain agents: clear every phase file so stale findings never count, then route the phase diff. Only
  // routed domains review this round; skipped ones (no matching change) run no agent and G3 needs no file from them.
  const complianceScope = readJsonIfExists(artifactPath(dir, 'compliance-scope.json'));
  for (const a of complianceScope?.agents ?? []) fs.rmSync(artifactPath(dir, `phase-${values.phase}/review-findings-${a}.json`), { force: true });
  let complianceRoute = { agents: [], skipped: [] };
  if (complianceScope?.agents?.length) {
    const diff = execFileSync('git', ['-C', repo, 'diff', '--no-renames', '--unified=0', `${values.base}...${values.branch}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    complianceRoute = compliance.route(complianceScope, readJsonIfExists(artifactPath(dir, 'compliance-plan.json')), changedFiles, compliance.addedLinesByFile(diff));
    compliance.writeRoute(dir, { phase: values.phase, base: values.base, branch: values.branch, ...complianceRoute });
  }
  out({ phase: values.phase, uiChanged, uiFiles, changedFiles, uxFindings: uiChanged ? 'cleared: ux-reviewer writes them this round' : 'empty: no UI files changed',
    complianceAgents: complianceRoute.agents, complianceSkipped: complianceRoute.skipped, ...(drift ? { outsideImpact: drift.outside } : {}) });
};

// ---- existing projects: request size, change impact, human PRs

/** The profile repo a directory is (by its workspace path), else the folder name. */
function repoNameOf(dir, repoDir) {
  const root = projectRoot();
  const manifest = readJsonIfExists(artifactPath(dir, 'project-profile.json'));
  const hit = manifest?.repos.find((r) => path.resolve(root, r.path) === path.resolve(repoDir));
  return hit?.name ?? path.basename(path.resolve(repoDir));
}

/**
 * Compare a diff with the impact report (existing mode only): files outside the predicted impact. Each check is
 * appended to artifacts/impact-drift.json, so the report the gates approved stays unchanged. Null in new mode.
 */
function impactDrift(dir, { repo, repoName, changedFiles, where }) {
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

/**
 * Engine plan of a command (ADR-029, ADR-030): the config's engines keys; the plugin-installed engines and their
 * indexes are in the plugin data dir, never a repo. Required: an engine that is not off must run.
 */
const enginePlan = (config) => engines.planEngines({ config, dataDir: sharedDataDir(), required: true });

/** Engines folders of every other plugin data dir (the other CLI's, an older install): a pinned copy there is adopted, not downloaded again (ADR-038). */
const engineSearchDirs = () => dataDirs().map(engines.engineDataDir);

/**
 * Install the engines a step uses (no-op when the pinned versions are present; a changed pin is installed and the
 * old one pruned). Throws EngineRequiredError naming the engine, the step and the fix when a required one cannot be
 * installed. Returns the `engineInstall` part of the command's output.
 */
async function ensureEnginesFor(config, step, { keys, required } = {}) {
  const r = await engines.ensureEngines({ config, dataDir: sharedDataDir(), searchDirs: engineSearchDirs(), step, ...(keys ? { keys } : {}), ...(required ? { required } : {}) });
  return { engines: r.engines.map(({ id, version, status, via, pruned, adoptedFrom }) => ({ id, version, status, ...(via ? { via } : {}), ...(pruned?.length ? { pruned } : {}), ...(adoptedFrom ? { adoptedFrom } : {}) })), warnings: r.warnings };
}

/** Stop a step whose required engine did not run: write the engine report first (the measurement), then throw. */
function stopOnEngineFailure(plan, step, report) {
  const failed = engines.requiredFailures(plan);
  if (!failed.length) return;
  if (report) writeEngineReport(...report);
  throw engines.requiredError(failed, step);
}

/** Merge a command's engine sections into a scope's engine-report.json, join the cost ledger, validate and write it. */
function writeEngineReport(file, scope, plan, ledgerFile) {
  if (!file || !plan.updates.length) return null;
  const report = engines.joinCost(engines.mergeReport(readJsonIfExists(file), { scope, updates: plan.updates }), engines.readLedger(ledgerFile));
  writeJson(file, assertValid('engine-report.schema.json', report, engines.REPORT_FILE));
  return file;
}

const gitChanged = (repo, base, branch) => execFileSync('git', ['-C', repo, 'diff', '--name-only', '--no-renames', '-z', `${base}...${branch}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0').filter(Boolean);

commands['request-size'] = async ([runId, size, ...rest]) => {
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

commands.impact = async ([action, ...args]) => {
  const usage = 'impact analyze [<runId>] [--base <ref> --head <ref>] [--seed <file>] [--profile-dir <dir>] [--repos a,b] [--depth <size>] [--request "..."] [--out <file>] [--engine-report <file>] | impact check <runId> | impact diff <runId> --base <ref> --branch <ref> [--repo <dir>] [--repo-name <name>] [--task <id>]';
  if (!['check', 'diff', 'analyze'].includes(action)) throw new UsageError(usage);
  if (action === 'analyze') { await impactAnalyze(args, usage); return; }
  const [runId, ...rest] = args;
  const { dir, state } = runCtx(runId);
  if (state.mode !== 'existing') throw new Error('impact applies to existing-project runs (init-run --project)');
  const file = artifactPath(dir, 'impact-report.json');
  const report = assertValid('impact-report.schema.json', readJson(file), 'impact-report.json');
  if (action === 'check') {
    const systemMap = readJsonIfExists(path.join(state.profileDir, 'system-map.json'));
    const errors = [...impact.checkReport(report, { systemMap, repos: profileRepos(dir) }), ...impact.analysisErrors(report, readJsonIfExists(artifactPath(dir, 'impact-analysis.json')))];
    if (!errors.length) st.recordArtifact(dir, 'impact-report', 'artifacts/impact-report.json', { dependsOn: ['brief', 'project-profile'] });
    out({ valid: !errors.length, errors, flowsAtRisk: report.flowsAtRisk.map((f) => f.id), repos: report.repos.map((r) => r.name), gaps: report.gaps.map((g) => g.id), depth: report.depth });
    if (errors.length) process.exitCode = 1;
    return;
  }
  const { values } = parseArgs({ args: rest, options: { base: { type: 'string' }, branch: { type: 'string' }, repo: { type: 'string' }, 'repo-name': { type: 'string' }, task: { type: 'string' } } });
  if (!values.base || !values.branch || [values.base, values.branch].some((r) => r.startsWith('-'))) throw new UsageError(usage);
  const repo = path.resolve(values.repo || projectRoot());
  const changedFiles = gitChanged(repo, values.base, values.branch);
  const d = impactDrift(dir, { repo, repoName: values['repo-name'], changedFiles, where: values.task ? `task ${values.task}` : `${values.base}...${values.branch}` });
  out({ repo: d.repo, changedFiles, outsideImpact: d.outside, note: d.outside.length ? 'files outside the predicted impact: the code reviewer flags each one; the impact-analyst updates the report if the change is right' : 'every changed file was predicted' });
};

/**
 * impact analyze: the deterministic impact chain. With a run (existing mode): the profile's repos, the request
 * size as depth, the brief's title as request, artifacts/impact-seed.json when present; writes
 * artifacts/impact-report.json and the untouched copy artifacts/impact-analysis.json (the analyst may add to the
 * report, never drop what the script found). Without a run: --profile-dir, output to --out or stdout.
 * The impact engine (engines.impact, ADR-029) adds its items tagged by source; its use or skip is measured in the
 * run's artifacts/engine-report.json (without a run: --engine-report, else next to --out). With a diff, codegraph is
 * installed first and must run (ADR-030): otherwise the command stops, unless engines.impact is off.
 */
async function impactAnalyze(args, usage) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    base: { type: 'string' }, head: { type: 'string' }, seed: { type: 'string' }, 'profile-dir': { type: 'string' }, repos: { type: 'string' },
    depth: { type: 'string' }, request: { type: 'string' }, out: { type: 'string' }, 'engine-report': { type: 'string' },
  } });
  if (!!values.base !== !!values.head || [values.base, values.head].some((r) => r?.startsWith('-'))) throw new UsageError(`--base and --head go together; ${usage}`);
  if (values.depth && !st.REQUEST_SIZES.includes(values.depth)) throw new UsageError(`--depth ${st.REQUEST_SIZES.join('|')}`);
  const root = projectRoot();
  let run = null;
  if (positionals[0]) {
    run = runCtx(positionals[0]);
    if (run.state.mode !== 'existing') throw new Error('impact applies to existing-project runs (init-run --project)');
  } else if (!values['profile-dir']) throw new UsageError(`impact analyze needs a run id or --profile-dir; ${usage}`);
  const profileDir = run ? run.state.profileDir : path.resolve(root, values['profile-dir']);
  const manifest = readJsonIfExists(run ? artifactPath(run.dir, 'project-profile.json') : path.join(profileDir, pp.MANIFEST));
  if (!manifest) throw new Error(`no project profile manifest in ${profileDir}`);
  const only = values.repos ? values.repos.split(',').map((x) => x.trim()).filter(Boolean) : null;
  const repos = manifest.repos.filter((r) => !only || only.includes(r.name)).map((r) => ({ name: r.name, dir: path.resolve(root, r.path) })).filter((r) => fs.existsSync(r.dir));
  const seedFile = values.seed ? path.resolve(root, values.seed) : run && fs.existsSync(artifactPath(run.dir, 'impact-seed.json')) ? artifactPath(run.dir, 'impact-seed.json') : null;
  const seed = seedFile ? assertValid('impact-seed.schema.json', readJson(seedFile), path.basename(seedFile)) : null;
  if (!seed && !values.base) throw new UsageError(`impact analyze needs --base and --head, or a seed (artifacts/impact-seed.json or --seed); ${usage}`);
  const brief = run ? readJsonIfExists(artifactPath(run.dir, 'brief.json')) : null;
  const config = run ? effectiveOf(run.dir)?.config : onboardEffective(root, manifest.project)?.config;
  // The engine runs only on a diff: install it first (a no-op when the pinned version is present).
  if (values.base) await ensureEnginesFor(config, 'impact analyze', { keys: ['impact'] });
  const plan = enginePlan(config);
  const report = analyzeImpact({ repos, base: values.base, head: values.head, seed, systemMap: readJsonIfExists(path.join(profileDir, 'system-map.json')),
    request: values.request ?? seed?.request ?? brief?.title, depth: values.depth ?? run?.state.requestSize ?? 'small', engines: plan });
  assertValid('impact-report.schema.json', report, 'impact-report.json');
  const outFile = values.out ? path.resolve(root, values.out) : run ? artifactPath(run.dir, 'impact-report.json') : null;
  const reportFile = run ? artifactPath(run.dir, engines.REPORT_FILE) : values['engine-report'] ? path.resolve(root, values['engine-report']) : outFile ? path.join(path.dirname(outFile), engines.REPORT_FILE) : null;
  const reportArgs = [reportFile, run ? { kind: 'run', id: run.runId } : { kind: 'standalone', id: manifest.project }, plan, run ? budget.ledgerPath(run.dir) : null];
  stopOnEngineFailure(plan, 'impact analyze', reportArgs);
  if (outFile) writeJson(outFile, report);
  if (run) writeJson(artifactPath(run.dir, 'impact-analysis.json'), report);
  const engineReport = writeEngineReport(...reportArgs);
  const summary = { touched: report.touched.length, dependents: report.dependents.length, flowsAtRisk: report.flowsAtRisk.map((f) => f.id), repos: report.repos.map((r) => r.name), gaps: report.gaps.map((g) => g.id), tools: report.analysis.tools,
    engines: report.analysis.engines, ...(engineReport ? { engineReport } : {}) };
  out(outFile ? { file: outFile, ...summary, next: run ? 'impact-analyst adds judgement to the report (no file exploration), then "impact check"' : undefined } : report);
}

commands['human-prs'] = async ([runId]) => {
  const { dir, state } = runCtx(runId);
  if (state.mode !== 'existing') throw new Error('human-prs applies to existing-project runs (init-run --project)');
  const report = impactOf(dir);
  const names = report ? report.repos.filter((r) => !r.new).map((r) => r.name) : profileRepos(dir);
  const repos = names.map((name) => ({ name, remote: readJsonIfExists(pp.repoMapFile(state.profileDir, name))?.remote }));
  const trackedUrls = Object.values(readJsonIfExists(artifactPath(dir, 'pr-tracker.json'))?.prs || {}).map((p) => p.url);
  const { prs, errors } = impact.fetchHumanPrs(repos, { trackedUrls });
  const plan = readJsonIfExists(artifactPath(dir, 'plan.json'));
  const overlaps = plan ? impact.humanPrOverlaps(plan, prs, profileRepos(dir)) : [];
  const result = { checkedAt: new Date().toISOString(), prs, overlaps, errors };
  writeJson(artifactPath(dir, 'human-prs.json'), result);
  out({ file: artifactPath(dir, 'human-prs.json'), prs: prs.length, overlaps, errors });
};

// ---- affected checks (ADR-028): what a change can break, for QA and developers; CI runs the full suites

/**
 * `affected <runId> --repo <dir> [--base <ref>] [--head <ref>] [--pr <owner/repo#n>] [--out <file>]`: the changed
 * files, shared-code check, Nx affected projects, related tests and the commands to run (argument arrays, no
 * shell). In existing-project mode the repo map of the run's profile names the default branch and shared code.
 * --pr adds that PR's CI check runs on its head from the watcher's snapshot, the evidence QA cites for full suites.
 */
commands.affected = async ([runId, ...args]) => {
  const usage = 'affected <runId> --repo <dir> [--base <ref>] [--head <ref>] [--pr <owner/repo#n>] [--out <file>]';
  const { values } = parseArgs({ args, options: { repo: { type: 'string' }, base: { type: 'string' }, head: { type: 'string' }, pr: { type: 'string' }, out: { type: 'string' } } });
  if (!runId || runId.startsWith('-') || !values.repo) throw new UsageError(usage);
  const { dir, state } = runCtx(runId);
  const root = projectRoot();
  const repoDir = path.resolve(root, values.repo);
  const entry = (readJsonIfExists(artifactPath(dir, 'project-profile.json'))?.repos ?? []).find((r) => path.resolve(root, r.path) === repoDir);
  const name = entry?.name ?? path.basename(repoDir);
  const repoMap = state.profileDir && /^[A-Za-z0-9_.-]+$/.test(name) ? readJsonIfExists(pp.repoMapFile(state.profileDir, name)) : null;
  const result = { repoName: name, ...affectedSet({ repo: repoDir, base: values.base, head: values.head, repoMap }) };
  if (values.pr) {
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[0-9]+$/.test(values.pr)) throw new UsageError('--pr must be <owner/repo#n>');
    result.ci = ciEvidence(readJsonIfExists(artifactPath(dir, 'pr-watch-state.json')), values.pr)
      ?? { pr: values.pr, headSha: null, complete: false, checks: [], reason: 'no watcher snapshot of this PR yet (pr-digest or watch-prs writes it)' };
  }
  if (values.out) writeJson(path.resolve(root, values.out), result);
  out(result);
};

// ---- onboarding an existing project (/brief2app:onboard): steps, profile checks, G0

/** Facts of one repo (onboard facts), next to the onboarding state: regenerable, so not part of the profile. */
const factsFile = (root, project, repo) => path.join(pp.onboardingDir(root, project), 'facts', `${repo}.json`);

/** Fetch one repo's origin (best effort) before a snapshot, so the default branch is the remote one. */
function fetchDefault(repoDir, name) {
  try {
    execFileSync('git', ['-C', repoDir, 'fetch', '--quiet', 'origin'], { stdio: ['ignore', 'ignore', 'pipe'] });
    return [];
  } catch (err) {
    return [`fetch ${name}: ${String(err.stderr || err.message).trim().split('\n')[0]}`];
  }
}

const onboardEffective = (root, project) => readJsonIfExists(path.join(pp.onboardingDir(root, project), 'effective-config.json'));

/** Errors that keep G0 from being presented or approved. */
function onboardGateErrors(state, config) {
  const errs = [];
  if (state.missing.length) errs.push(`missing repos: ${state.missing.join(', ')} (clone them side by side in the workspace, then "onboard init --project ${state.project} --recheck")`);
  for (const s of pp.ONBOARD_STEPS.slice(0, -1)) if (!['done', 'skipped'].includes(state.steps[s]?.status)) errs.push(`step ${s} is ${state.steps[s]?.status ?? 'pending'}`);
  errs.push(...pp.checkProfileFiles(state.profileDir, { repos: state.repos, config }));
  // The smoke task is attempted per repo even when it fails (a failure does not block G0); it is never skipped.
  if (state.steps.smoke?.status === 'skipped') errs.push(`step smoke was skipped: attempt the smoke task per repo and record each result ("onboard smoke ${state.project} <repo> --status passed|failed")`);
  if (['done', 'skipped'].includes(state.steps.smoke?.status)) {
    for (const r of state.refresh?.length ? state.refresh : state.repos) if (!state.smoke?.[r]) errs.push(`no smoke result for ${r} ("onboard smoke ${state.project} ${r} --status passed|failed")`);
  }
  return errs;
}

/**
 * The checked repo links of a profile: what the scripts found in the system map and index, corrected by the system
 * mapper's link-corrections.json (never added to by an agent). { links, derived, applied, errors }.
 */
function profileLinks(dir, repos) {
  const systemMap = readJsonIfExists(path.join(dir, 'system-map.json'));
  if (!systemMap) return { links: [], derived: 0, applied: [], errors: ['system-map.json is missing: run the system-map step'] };
  return repoLinksLib.repoLinks({ systemMap, index: readJsonIfExists(path.join(dir, 'system-index.json')), corrections: readJsonIfExists(path.join(dir, repoLinksLib.CORRECTIONS_FILE)), repos });
}

/** Which convention applies to a file of a repo: folder, then repo, then org (org always for policy). */
function conventionOut(dir, [, repo, file], values) {
  if (!repo || !file) throw new UsageError('onboard convention <project> <repo> <file> [--new]');
  out({ repo, file, ...pp.conventionFor(readJsonIfExists(pp.repoMapFile(dir, repo)), file, { newFile: values.new }), policy: 'org config, always' });
}

commands.onboard = async ([actionArg, ...rest]) => {
  let action = actionArg;
  const usage = 'onboard preflight [--project <name>] [--org-config <ref>] | onboard init --project <name> (--repos a,b | --all [--exclude a,b]) [--profile-dir <dir>] [--org-config <ref>] [--restart|--refresh|--recheck] | '
    + 'onboard init --project <name> (--add a,b | --add-new [--exclude a,b]) | onboard add <project> <repo>... | onboard status|next|compliance|agents|gate|stale|links|org-config <project> | onboard check <project> [--step <step>] | '
    + 'onboard snapshot <project> [<repo>...] [--fetch|--remove] | onboard facts <project> [<repo>...] | onboard facts --dir <repo folder> | onboard system-index <project> | '
    + 'onboard step <project> <step> <status> | onboard record-repo <project> <repo> | onboard smoke <project> <repo> --status passed|failed | onboard approve <project> [--decision ...] [--steps a,b] | onboard convention <project> <repo> <file> [--new]';
  const root = projectRoot();
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    project: { type: 'string' }, repos: { type: 'string' }, all: { type: 'boolean', default: false }, exclude: { type: 'string' }, add: { type: 'string' }, 'add-new': { type: 'boolean', default: false },
    'profile-dir': { type: 'string' }, 'org-config': { type: 'string' }, 'user-org-config': { type: 'string' },
    restart: { type: 'boolean', default: false }, refresh: { type: 'boolean', default: false }, recheck: { type: 'boolean', default: false }, fetch: { type: 'boolean', default: false },
    error: { type: 'string' }, status: { type: 'string' }, detail: { type: 'string' }, decision: { type: 'string', default: 'approve' }, comment: { type: 'string' },
    steps: { type: 'string' }, sha256: { type: 'string' }, new: { type: 'boolean', default: false },
    step: { type: 'string' }, remove: { type: 'boolean', default: false }, dir: { type: 'string' },
  } });
  const split = (s) => (s || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (action === 'add') {
    // onboard add <project> <repo>...: the same as init --project <project> --add <repo>,...
    if (positionals.length < 2) throw new UsageError('onboard add <project> <repo>...');
    values.project = positionals[0];
    values.add = [values.add, ...positionals.slice(1)].filter(Boolean).join(',');
    action = 'init';
  }

  if (action === 'preflight') {
    // Before onboarding starts: what it needs (the pinned engines) and what the org recommends (companion plugins),
    // so the human can install them first. Reads only; nothing is installed or written. A plugin cannot install
    // another plugin, so missing companions come with the commands the human runs, then a new session.
    const project = values.project ? pp.assertProjectName(values.project) : null;
    const exists = project ? fs.existsSync(pp.onboardingStatePath(root, project)) : false;
    const saved = exists ? pp.loadOnboarding(root, project).configSources ?? {} : {};
    const effective = await resolveConfig({ projectRoot: root, flag: values['org-config'] ?? saved.orgConfig, userConfigPath: values['user-org-config'] ?? saved.userOrgConfig });
    const config = effective.config;
    const enginesDir = engines.engineDataDir(sharedDataDir());
    const pins = engineInstall.enginePins();
    const keyOf = Object.fromEntries(Object.entries(engines.ENGINE_KEYS).flatMap(([k, ids]) => ids.map((id) => [id, k])));
    const engineList = Object.values(pins).map((pin) => {
      const setting = engines.settingOf(config, keyOf[pin.id]);
      return { id: pin.id, version: pin.version, status: setting === 'off' ? 'off' : engineInstall.installed(enginesDir, pin) ? 'present' : 'will-install' };
    });
    const companions = companionStatus(config, runtime(), process.env, root);
    const state = exists ? pp.loadOnboarding(root, project) : null;
    const blocked = requiredCompanionsProblem(config, runtime(), process.env, root);
    out({ ...(project ? { project } : {}), engines: engineList, companions: companions.plugins, missingCompanions: companions.missing, unknownCompanions: companions.unknown,
      ...(blocked ? { blocked: true, requiredCompanions: companions.required, blockedReason: blocked } : {}),
      ...(state ? { onboarding: { status: state.status, next: pp.nextStep(state) } } : {}),
      note: blocked
        ? 'stop: onboarding cannot start until the required companion plugins are installed. Show the human blockedReason (the install steps for this runtime), then have them restart the CLI and run the same onboard command: it resumes. Do not continue without them'
        : companionNote(companions) });
    if (blocked) process.exitCode = 1;
    return;
  }

  if (action === 'init') {
    const project = pp.assertProjectName(values.project);
    const exists = fs.existsSync(pp.onboardingStatePath(root, project));
    const adding = !!(values.add || values['add-new']);
    if (values.all && (values.repos || adding)) throw new UsageError('--all takes every git repo in the workspace: do not combine it with --repos, --add or --add-new');
    if (values.add && values['add-new']) throw new UsageError('use --add <repos> or --add-new, not both');
    if (values.exclude && !values.all && !values['add-new'] && !exists) throw new UsageError('--exclude goes with --all or --add-new (the folders to leave out)');
    if (exists && !values.restart && !values.refresh && !values.recheck && !adding) {
      // The same init command resumes: no state is rewritten (a CLI other than the one that started it can resume it). A different repo list needs --restart.
      let state = pp.loadOnboarding(root, project);
      const repos = split(values.repos);
      const same = !repos.length || (repos.length === state.repos.length && repos.every((r) => state.repos.includes(r)));
      if (!same) throw new Error(`project ${project} is already being onboarded with repos ${state.repos.join(', ')}: resume with the same repos (or none), add repos with "onboard init --add <repo>", refresh with "onboard init --refresh", or start over with --restart`);
      if (values.all) throw new Error(`project ${project} is already being onboarded: new repos of an --all project are added with "onboard init --project ${project} --add-new"; start over with --restart`);
      if (values.exclude) {
        state.exclude = [...new Set([...(state.exclude ?? []), ...split(values.exclude)])].sort();
        state = pp.saveOnboarding(root, state);
      }
      assertRequiredCompanions(onboardEffective(root, project)?.config ?? null, root, `onboarding ${project} cannot continue`);
      const engineSetup = await ensureEnginesFor(onboardEffective(root, project)?.config ?? null, `resuming onboarding ${project} (onboard init)`);
      const interrupted = pp.ONBOARD_STEPS.filter((s) => state.steps[s]?.status === 'running');
      out({ project, resumed: true, status: state.status, profileDir: state.profileDir, repos: state.repos, missing: state.missing, repoStatus: state.repoStatus,
        ...(interrupted.length ? { interrupted } : {}), warnings: engineSetup.warnings, engineInstall: engineSetup.engines, next: pp.nextStep(state) });
      return;
    }
    // --recheck, --refresh and --add continue with the org config sources onboarding started with, unless replaced:
    // re-resolving without them could drop the approver list and the compliance frameworks.
    const saved = (values.recheck || values.refresh || adding) && exists ? pp.loadOnboarding(root, project).configSources ?? {} : {};
    const sources = { orgConfig: values['org-config'] ?? saved.orgConfig, userOrgConfig: values['user-org-config'] ?? saved.userOrgConfig };
    const effective = await resolveConfig({ projectRoot: root, flag: sources.orgConfig, userConfigPath: sources.userOrgConfig });
    assertValid('effective-config.schema.json', effective, 'effective-config');
    const config = effective.config;
    const rememberedOrg = rememberOrgFlag(root, values['org-config'], effective);
    assertRequiredCompanions(config, root, `onboarding ${project} cannot start`);
    // Adding repos one at a time: decide first what is added, so a no-op or a missing folder changes and installs nothing.
    let plan = null;
    if (adding) {
      const profileDir = exists ? pp.loadOnboarding(root, project).profileDir : pp.profileDirFor(root, project, { explicit: values['profile-dir'], config });
      const manifest = readJsonIfExists(path.join(profileDir, pp.MANIFEST));
      if (!exists && !manifest) throw new Error(`project ${project} is not onboarded in this workspace and ${profileDir} holds no approved profile to add to: onboard it first (onboard init --project ${project} --repos <a>)`);
      const before = exists ? pp.loadOnboarding(root, project) : null;
      const known = before?.repos ?? manifest.repos.map((r) => r.name);
      const left = [...new Set([...(before?.exclude ?? []), ...split(values.exclude)])].sort();
      const wanted = values['add-new']
        ? workspaceLib.discoverRepos(root, { exclude: left, config }).repos.filter((r) => !known.includes(r))
        : split(values.add);
      const already = wanted.filter((r) => known.includes(r));
      const fresh = [...new Set(wanted.filter((r) => !known.includes(r)))];
      const missing = fresh.filter((r) => !fs.existsSync(path.join(root, r, '.git')));
      if (missing.length) {
        out({ project, added: [], already, missing, error: `${missing.join(', ')}: no git repo with that name in the workspace ${root}; nothing was cloned or changed. Clone it side by side with the others, then add it again` });
        process.exitCode = 1;
        return;
      }
      if (!fresh.length) {
        if (before && values.exclude) pp.saveOnboarding(root, Object.assign(before, { exclude: left }));
        out({ project, added: [], already, note: already.length ? `${already.join(', ')} ${already.length > 1 ? 'are' : 'is'} already onboarded: nothing to do` : 'no new repos in the workspace: nothing to do' });
        return;
      }
      plan = { fresh, already, profileDir, manifest, left };
    }
    // --all: which repos, before anything is installed or written.
    const found = values.all && !values.recheck && !values.refresh ? workspaceLib.discoverRepos(root, { exclude: split(values.exclude), config }) : null;
    if (found && !found.repos.length) throw new Error(`--all found no git repos side by side in ${root}${found.skipped.length ? ` (skipped: ${found.skipped.map((x) => `${x.name}: ${x.reason}`).join('; ')})` : ''}`);
    // Onboarding uses both engines (system-index): install them first, at the plugin's pins (ADR-030).
    const engineSetup = await ensureEnginesFor(config, `onboarding ${project} (onboard init)`);
    const keepSources = (st0) => {
      const cs = Object.fromEntries(Object.entries(sources).filter(([, v]) => v));
      if (Object.keys(cs).length) st0.configSources = cs;
      else delete st0.configSources;
      return pp.saveOnboarding(root, st0);
    };
    let state;
    if (values.recheck) {
      state = keepSources(pp.recheckRepos(root, pp.loadOnboarding(root, project)));
    } else if (plan) {
      // The profile of an approved project in a workspace that did not onboard it starts from the profile.
      let base = exists ? pp.loadOnboarding(root, project) : pp.createOnboarding(root, { project, repos: plan.manifest.repos.map((r) => r.name), profileDir: plan.profileDir, force: true });
      if (!exists) base = pp.markApproved(base, plan.manifest);
      const approved = exists ? base.status === 'approved' : true;
      if (plan.left.length) base.exclude = plan.left.filter((r) => !plan.fresh.includes(r));
      const r = pp.addRepos(root, base, plan.fresh, { approved });
      state = keepSources(r.state);
      writeJson(path.join(pp.onboardingDir(root, project), 'effective-config.json'), effective);
      out({ project, profileDir: state.profileDir, added: r.added, already: plan.already, refresh: state.refresh ?? [], repos: state.repos, repoStatus: state.repoStatus,
        note: `only ${r.added.join(', ')} ${r.added.length > 1 ? 'are' : 'is'} read; the system index, links and flows run again over all ${state.repos.length} repos, then G0 shows the new repos and the changed links`,
        warnings: [...effective.warnings, ...engineSetup.warnings], engineInstall: engineSetup.engines, next: pp.nextStep(state) });
      return;
    } else if (values.refresh) {
      const profileDir = exists ? pp.loadOnboarding(root, project).profileDir : pp.profileDirFor(root, project, { explicit: values['profile-dir'], config });
      const warnings = values.fetch ? fetchRepos(root, profileDir) : [];
      const status = pp.profileStatus(profileDir, { workspace: root, expectedRepos: config.projects?.[project]?.repos ?? [] });
      const manifest = readJsonIfExists(path.join(profileDir, pp.MANIFEST));
      if (!manifest) throw new Error(`no approved profile in ${profileDir} to refresh: onboard the project first`);
      const repos = [...status.stale.map((x) => x.repo), ...status.newRepos, ...split(values.repos)];
      if (!repos.length && status.current) { out({ project, current: true, refresh: [], warnings, engineInstall: engineSetup.engines, note: 'the profile is current: nothing to refresh' }); return; }
      state = exists ? pp.loadOnboarding(root, project)
        : pp.markApproved(pp.createOnboarding(root, { project, repos: manifest.repos.map((r) => r.name), profileDir, force: true }), manifest);
      if (repos.length) state = pp.startRefresh(root, state, repos);
      else {
        // No stale or new repo (a profile file changed, or G0 is not approved): only G0 is presented again.
        state.steps['gate:G0'] = { status: 'pending', attempts: state.steps['gate:G0']?.attempts ?? 0, updatedAt: new Date().toISOString() };
        state.status = 'running';
        state = pp.saveOnboarding(root, state);
      }
      state = keepSources(state);
      writeJson(path.join(pp.onboardingDir(root, project), 'effective-config.json'), effective);
      out({ project, profileDir, refresh: state.refresh ?? [], reasons: status.reasons, warnings, engineInstall: engineSetup.engines, next: pp.nextStep(state) });
      return;
    } else {
      const profileDir = pp.profileDirFor(root, project, { explicit: values['profile-dir'], config });
      const repos = found ? found.repos : split(values.repos);
      state = keepSources(pp.createOnboarding(root, { project, repos: repos.length ? repos : config.projects?.[project]?.repos ?? [], profileDir, force: values.restart,
        ...(found ? { all: true, exclude: found.excluded.map((x) => x.name), skipped: found.skipped } : {}) }));
      if (found) {
        writeJson(path.join(pp.onboardingDir(root, project), 'effective-config.json'), effective);
        out({ project, all: true, profileDir: state.profileDir, repos: state.repos, missing: state.missing, excluded: found.excluded, skipped: found.skipped, repoStatus: state.repoStatus,
          note: 'every git repo side by side was taken (the org knowledge repo too, unless excluded); the plugin\'s own checkout and folders that are not git repos were skipped',
          approvers: config.projects?.[project]?.approvers ?? [], complianceFrameworks: config.compliance?.frameworks ?? [], conflicts: effective.conflicts, warnings: [...effective.warnings, ...engineSetup.warnings], engineInstall: engineSetup.engines, next: pp.nextStep(state),
      ...(rememberedOrg ? { orgConfigRemembered: rememberedOrg.ref } : {}) });
        return;
      }
    }
    writeJson(path.join(pp.onboardingDir(root, project), 'effective-config.json'), effective);
    out({ project, profileDir: state.profileDir, repos: state.repos, missing: state.missing, approvers: config.projects?.[project]?.approvers ?? [],
      complianceFrameworks: config.compliance?.frameworks ?? [], conflicts: effective.conflicts, warnings: [...effective.warnings, ...engineSetup.warnings], engineInstall: engineSetup.engines, next: pp.nextStep(state),
      ...(rememberedOrg ? { orgConfigRemembered: rememberedOrg.ref } : {}) });
    return;
  }


  if (action === 'facts' && values.dir) {
    // Standalone: the facts of any repo folder, printed (nothing written).
    const dir = path.resolve(root, values.dir);
    out(assertValid('repo-facts.schema.json', repoFacts(dir, { repo: path.basename(dir) }), 'repo facts'));
    return;
  }
  const project = positionals[0];
  if (!project) throw new UsageError(usage);
  if (action === 'stale') {
    let profileDir = values['profile-dir'] ? path.resolve(root, values['profile-dir']) : null;
    let config = null;
    if (!profileDir) {
      const state = pp.loadOnboarding(root, project);
      profileDir = state.profileDir;
      config = onboardEffective(root, project)?.config;
    }
    const warnings = values.fetch ? fetchRepos(root, profileDir) : [];
    out({ project, profileDir, ...pp.profileStatus(profileDir, { workspace: root, expectedRepos: config?.projects?.[project]?.repos ?? [] }), warnings });
    return;
  }
  // In a workspace that did not onboard the project (its profile comes from the knowledge repo), the developer
  // profiles and convention lookups work from the approved profile alone.
  if (['agents', 'convention'].includes(action) && values['profile-dir'] && !fs.existsSync(pp.onboardingStatePath(root, pp.assertProjectName(project)))) {
    const dir = path.resolve(root, values['profile-dir']);
    const manifest = assertValid('project-profile.schema.json', readJson(path.join(dir, pp.MANIFEST)), pp.MANIFEST);
    if (action === 'agents') {
      const r = pp.writeDevelopers({ root, profileDir: dir, project, repos: manifest.repos.map((x) => x.name), config: null });
      out({ ...r, agents: manifest.repos.map((x) => impact.developerRole(x.name)) });
      if (r.errors.length) process.exitCode = 1;
    } else {
      conventionOut(dir, positionals, values);
    }
    return;
  }
  const state = pp.loadOnboarding(root, project);
  const config = onboardEffective(root, project)?.config;
  const dir = state.profileDir;

  if (action === 'status' || action === 'next') {
    const errors = onboardGateErrors(state, config);
    const drift = state.all ? workspaceLib.workspaceDrift(root, state, config) : null;
    out({ project, status: state.status, profileDir: dir, ...(state.all ? { all: true } : {}), repos: state.repos, missing: state.missing, refresh: state.refresh ?? [], next: pp.nextStep(state),
      repoStatus: state.repoStatus,
      ...(drift ? { newRepos: drift.newRepos, excluded: drift.excluded, ...(state.skipped?.length ? { skipped: state.skipped } : {}),
        ...(drift.newRepos.length ? { newReposNote: `onboard them with "onboard init --project ${project} --add-new" (or --add <repo> one at a time)` } : {}) } : {}),
      steps: pp.ONBOARD_STEPS.map((s) => ({ step: s, status: state.steps[s]?.status ?? 'pending', ...(state.steps[s]?.error ? { error: state.steps[s].error } : {}), ...(state.steps[s]?.runtime ? { runtime: state.steps[s].runtime } : {}) })),
      smoke: state.smoke ?? {}, snapshots: state.snapshots ?? {}, ...(action === 'status' ? { gateErrors: errors } : {}) });
  } else if (action === 'step') {
    const [, step, status] = positionals;
    if (!['pending', 'running', 'done', 'failed', 'skipped'].includes(status)) throw new UsageError('onboard step <project> <step> pending|running|done|failed|skipped [--error msg]');
    const name = pp.stepName(step);
    if (name === 'gate:G0' && status === 'done' && !(ap.explain(dir, 'G0').record?.decision === 'approve')) throw new Error('Cannot mark gate:G0 done: record the decision with "onboard approve"');
    if (name === 'repos' && status === 'done' && state.missing.length) throw new Error(`Cannot mark repos done: missing ${state.missing.join(', ')}`);
    if (name === 'smoke' && status === 'skipped') throw new Error('Cannot skip smoke: attempt it per repo and record each result with "onboard smoke" (a failed result does not block G0)');
    const s = pp.updateStep(root, project, name, status, { error: values.error });
    out({ project, step: name, status, next: pp.nextStep(s) });
  } else if (action === 'snapshot') {
    // Pin what the readers inspect: each repo's default-branch commit, in its clean checkout or a detached worktree.
    if (values.remove) {
      const removed = pp.removeSnapshots(state);
      pp.saveOnboarding(root, state);
      out({ project, removed });
      return;
    }
    const repos = positionals.length > 1 ? positionals.slice(1) : pp.workRepos(state).filter((r) => pp.needsRead(state, r));
    for (const r of repos) if (!state.repos.includes(r)) throw new UsageError(`repo must be one of: ${state.repos.join(', ')}`);
    const warnings = values.fetch ? repos.flatMap((r) => fetchDefault(path.join(state.workspace, r), r)) : [];
    state.snapshots ??= {};
    for (const r of repos) {
      const branch = readJsonIfExists(pp.repoMapFile(dir, r))?.defaultBranch;
      state.snapshots[r] = pp.takeSnapshot(root, project, path.join(state.workspace, r), r, { branch });
    }
    pp.markRepos(state, repos, 'snapshot');
    pp.saveOnboarding(root, state);
    out({ project, snapshots: Object.fromEntries(repos.map((r) => [r, state.snapshots[r]])), warnings });
  } else if (action === 'facts') {
    // Step read-repos, script first: parse each repo's snapshot into facts the repo-reader reads instead of raw files.
    const repos = positionals.length > 1 ? positionals.slice(1) : pp.workRepos(state).filter((r) => pp.needsRead(state, r));
    const written = {};
    for (const r of repos) {
      if (!state.repos.includes(r)) throw new UsageError(`repo must be one of: ${state.repos.join(', ')}`);
      const snap = state.snapshots?.[r];
      if (!snap) throw new Error(`no snapshot of ${r}: run "onboard snapshot ${project}" first`);
      pp.verifySnapshot(snap);
      const facts = assertValid('repo-facts.schema.json', repoFacts(snap.path, { repo: r, defaultBranch: snap.branch }), `facts of ${r}`);
      writeJson(factsFile(root, project, r), facts);
      written[r] = { file: factsFile(root, project, r), commit: facts.commit, snapshot: snap.path, ciChecks: facts.repoMap.ciChecks.length, openapi: facts.openapi.length, nx: !!facts.nx };
    }
    pp.markRepos(state, repos, 'facts');
    pp.saveOnboarding(root, state);
    out({ project, facts: written });
  } else if (action === 'system-index') {
    // Step system-map, script first: tool graphs, contracts and the dependency index into system-map.json.
    // The system index covers every repo. Repos outside this round (already read, or onboarded earlier) have no snapshot or
    // facts any more, so they are rebuilt at the commit they were read at, by script: no reader runs again.
    for (const r of state.repos) {
      if (pp.needsRead(state, r) || (state.snapshots?.[r] && readJsonIfExists(factsFile(root, project, r)))) continue;
      const recorded = readJsonIfExists(pp.repoMapFile(dir, r))?.recorded;
      if (!recorded?.commit) continue;
      state.snapshots ??= {};
      state.snapshots[r] = pp.takeSnapshot(root, project, path.join(state.workspace, r), r, { branch: readJsonIfExists(pp.repoMapFile(dir, r))?.defaultBranch, commit: recorded.commit });
      writeJson(factsFile(root, project, r), assertValid('repo-facts.schema.json', repoFacts(state.snapshots[r].path, { repo: r, defaultBranch: state.snapshots[r].branch }), `facts of ${r}`));
      pp.saveOnboarding(root, state);
    }
    const repos = state.repos.map((r) => {
      const snap = state.snapshots?.[r];
      const facts = readJsonIfExists(factsFile(root, project, r));
      if (!snap || !facts) throw new Error(`${r}: run "onboard snapshot ${project}" and "onboard facts ${project}" first`);
      if (facts.commit !== snap.commit) throw new Error(`facts of ${r} are from ${facts.commit}, the snapshot is ${snap.commit}: run "onboard facts ${project} ${r}" again`);
      pp.verifySnapshot(snap);
      return { name: r, dir: snap.path, facts };
    });
    const mapFile = path.join(dir, 'system-map.json');
    await ensureEnginesFor(config, `onboard system-index ${project}`);
    const plan = enginePlan(config);
    const { index, systemMap } = buildSystemIndex({ project, repos, existing: readJsonIfExists(mapFile), engines: plan });
    const reportArgs = [path.join(pp.onboardingDir(root, project), engines.REPORT_FILE), { kind: 'onboarding', id: project }, plan, null];
    stopOnEngineFailure(plan, `onboard system-index ${project} (step system-map)`, reportArgs);
    writeJson(path.join(dir, 'system-index.json'), assertValid('system-index.schema.json', index, 'system-index.json'));
    writeJson(mapFile, assertValid('system-map.schema.json', systemMap, 'system-map.json'));
    const engineReport = writeEngineReport(...reportArgs);
    out({ project, systemIndex: path.join(dir, 'system-index.json'), systemMap: mapFile, tools: index.tools, engines: index.engines, ...(engineReport ? { engineReport } : {}),
      counts: { contracts: systemMap.contracts.length, calls: systemMap.calls.length, dependencyIndex: systemMap.dependencyIndex.length, clientMethods: index.clientMethods.length, routes: (systemMap.routes ?? []).length, flows: systemMap.flows.length, uiFlows: (index.uiFlows ?? []).length, engineConflicts: (index.engineConflicts ?? []).length },
      next: 'system-mapper adds the user flows and their entry points' });
  } else if (action === 'record-repo') {
    const repo = positionals[1];
    if (!state.repos.includes(repo)) throw new UsageError(`repo must be one of: ${state.repos.join(', ')}`);
    const facts = readJsonIfExists(factsFile(root, project, repo));
    const recorded = pp.recordRepo(dir, state.workspace, repo, { snapshot: state.snapshots?.[repo], facts });
    pp.markRepos(state, [repo], 'read', { commit: recorded.commit });
    pp.saveOnboarding(root, state);
    out({ project, repo, file: pp.repoMapFile(dir, repo), recorded, repoStatus: state.repoStatus[repo] });
  } else if (action === 'check') {
    // --step <name>: only what exists by the end of that step (for example system-map before compliance).
    const errors = pp.checkProfileFiles(dir, { repos: state.repos, config, upTo: values.step });
    out({ valid: !errors.length, errors, files: pp.profileFiles(dir), ...(values.step ? { upTo: pp.stepName(values.step) } : {}) });
    if (errors.length) process.exitCode = 1;
  } else if (action === 'compliance') {
    const file = path.join(dir, 'compliance-profile.json');
    if (!config?.compliance?.frameworks?.length) { out({ frameworks: [], note: 'the org config sets no compliance frameworks' }); return; }
    const profile = assertValid('compliance-profile.schema.json', readJson(file), 'compliance-profile.json');
    const controls = pp.complianceControls(profile, config);
    writeJson(path.join(dir, 'compliance-controls.json'), controls);
    out({ file: path.join(dir, 'compliance-controls.json'), frameworks: controls.frameworks, agents: controls.agents, applicable: controls.applicable.length, notApplicable: controls.notApplicable.length });
  } else if (action === 'agents') {
    const r = pp.writeDevelopers({ root, profileDir: dir, project, repos: state.repos, config });
    if (!r.errors.length) { pp.markRepos(state, pp.workRepos(state), 'agents'); pp.saveOnboarding(root, state); }
    out({ ...r, agents: state.repos.map(impact.developerRole), next: 'run "profiles validate"; if the session does not list a new agent type, ask the human to reload agents (/agents) once' });
    if (r.errors.length) process.exitCode = 1;
  } else if (action === 'smoke') {
    const repo = positionals[1];
    if (!state.repos.includes(repo)) throw new UsageError(`repo must be one of: ${state.repos.join(', ')}`);
    if (!['passed', 'failed'].includes(values.status)) throw new UsageError('onboard smoke <project> <repo> --status passed|failed [--detail "..."]');
    state.smoke = { ...(state.smoke ?? {}), [repo]: { status: values.status, at: new Date().toISOString(), ...(values.detail ? { detail: values.detail } : {}) } };
    pp.saveOnboarding(root, state);
    out({ project, repo, smoke: state.smoke[repo] });
  } else if (action === 'gate') {
    const errors = onboardGateErrors(state, config);
    if (errors.length) {
      out({ ready: false, gate: 'G0', errors });
      process.exitCode = 1;
      return;
    }
    const approvers = config?.projects?.[project]?.approvers ?? [];
    const manifest = pp.buildManifest(dir, { project, repos: state.repos, approvers });
    const sha256 = pp.writeManifest(dir, manifest);
    const approved = ap.explain(dir, 'G0').record?.decision === 'approve';
    const controls = readJsonIfExists(path.join(dir, 'compliance-controls.json'));
    const found = profileLinks(dir, state.repos);
    const lastApproved = pp.lastApprovedData(dir);
    const org = orgProposal.prepareProposal(root, { project, repos: state.repos, links: found.links, sources: onboardEffective(root, project)?.sources });
    const result = {
      ready: true, gate: 'G0', artifact: path.join(dir, pp.MANIFEST), sha256, alreadyApproved: approved, approvers,
      diff: pp.manifestDiff(lastApproved, manifest),
      links: { total: found.links.length, corrected: found.applied.length, ...repoLinksLib.linksDiff(lastApproved?.links ?? [], found.links) },
      orgConfig: { kind: org.kind, ...(org.file ? { file: org.file } : {}), ...(org.ref ? { ref: org.ref }  : {}), changed: org.changed, proposalFile: org.proposalFile, diffFile: org.diffFile, diff: org.diff, instructions: org.instructions },
      repoStatus: state.repoStatus,
      repos: manifest.repos.map((r) => ({ name: r.name, commit: r.commit, ref: r.ref })),
      orgConfigGaps: Object.fromEntries(state.repos.map((r) => [r, readJson(pp.repoMapFile(dir, r)).orgConfigGaps.length])),
      smokeFailed: Object.entries(state.smoke ?? {}).filter(([, v]) => v.status === 'failed').map(([repo, v]) => ({ repo, detail: v.detail })),
      ...(controls ? { complianceControls: { applicable: controls.applicable.length, notApplicable: controls.notApplicable.length, agents: controls.agents } } : {}),
    };
    if (!approved) {
      state.pending = { sha256, ...(orgProposal.proposalDigest(root, project) ? { proposalSha256: orgProposal.proposalDigest(root, project) } : {}), createdAt: new Date().toISOString() };
      state.status = 'awaiting_approval';
      pp.saveOnboarding(root, state);
      result.instructions = `Review ${path.join(dir, pp.MANIFEST)} and the profile files, then run: node ${path.join(PLUGIN_ROOT, 'bin', 'brief2app.mjs')} onboard approve ${project} [--decision approve|approve_with_changes|reject] [--steps <steps to re-run>] [--comment "..."]`;
    }
    out(result);
  } else if (action === 'approve') {
    if (!['approve', 'approve_with_changes', 'reject'].includes(values.decision)) throw new UsageError('--decision approve|approve_with_changes|reject');
    const steps = split(values.steps).map(pp.stepName);
    if (values.decision === 'approve_with_changes' && !steps.length) throw new UsageError('approve_with_changes needs --steps <the steps to re-run, e.g. read-repos,system-map>');
    const identity = ap.approverIdentity();
    const denied = pp.approverError(identity, config?.projects?.[project]?.approvers ?? []);
    if (denied) throw new Error(denied);
    if (values.decision !== 'reject') {
      const errors = onboardGateErrors(state, config);
      if (errors.length) throw new Error(`G0 cannot be approved:\n  - ${errors.join('\n  - ')}`);
    }
    const manifestFile = path.join(dir, pp.MANIFEST);
    if (!fs.existsSync(manifestFile)) throw new Error(`run "onboard gate ${project}" first`);
    // The manifest must still describe the profile on disk: re-check it before binding the decision.
    const manifest = pp.buildManifest(dir, { project, repos: state.repos, approvers: config?.projects?.[project]?.approvers ?? [] });
    if (JSON.stringify(manifest) !== JSON.stringify(readJson(manifestFile))) throw new Error(`the profile changed since "onboard gate": run it again to review the new revision`);
    // The org config proposal is outside the profile folder: it must be the one G0 showed, or approval would write something nobody reviewed.
    if (values.decision === 'approve' && state.pending?.proposalSha256 && state.pending.proposalSha256 !== orgProposal.proposalDigest(root, project)) {
      throw new Error(`the org config proposal changed since "onboard gate": run it again to review the new proposal`);
    }
    const rec = ap.recordDecision(dir, { gate: 'G0', decision: values.decision, comments: values.comment, approver: identity,
      data: { ...pp.approvalData(manifest, { links: profileLinks(dir, state.repos).links }), ...(steps.length ? { rerun: steps } : {}) }, expectedSha256: values.sha256 ?? state.pending?.sha256 });
    delete state.pending;
    let orgConfig;
    if (values.decision === 'approve') {
      state.status = 'approved';
      state.steps['gate:G0'] = { status: 'done', attempts: (state.steps['gate:G0']?.attempts ?? 0) + 1, updatedAt: new Date().toISOString(), runtime: runtime().id };
      for (const r of pp.workRepos(state)) pp.markRepos(state, [r], 'done', { commit: manifest.repos.find((x) => x.name === r)?.commit });
      delete state.refresh;
      orgConfig = orgProposal.applyProposal(root, project);
    } else if (values.decision === 'approve_with_changes') {
      pp.resetSteps(state, steps);
      state.status = 'running';
    } else state.status = 'rejected';
    pp.saveOnboarding(root, state);
    out({ ...rec, next: pp.nextStep(state), ...(orgConfig ? { orgConfig } : {}), repoStatus: state.repoStatus });
  } else if (action === 'links') {
    const found = profileLinks(dir, state.repos);
    out({ project, repos: state.repos, ...found, next: found.errors.length ? 'fix the link corrections of the system mapper' : null });
    if (found.errors.length) process.exitCode = 1;
  } else if (action === 'org-config') {
    const found = profileLinks(dir, state.repos);
    if (found.errors.length) throw new Error(`the repo links have errors:\n  - ${found.errors.join('\n  - ')}`);
    const org = orgProposal.prepareProposal(root, { project, repos: state.repos, links: found.links, sources: onboardEffective(root, project)?.sources });
    out({ project, ...org, note: 'a proposal only: a local org config is updated in place after G0 is approved; brief2app never pushes' });
  } else if (action === 'convention') conventionOut(dir, positionals, values);
  else throw new UsageError(usage);
};

// ---- ADRs: MADR 4.0 files with `paths`, an index.md per folder, and the file-to-decision lookup

commands.adr = async ([action, ...rest]) => {
  const usage = 'adr index <dir> | adr check <dir> [--source recorded-from-code] | adr for-files --dir <dir> [--dir <dir>...] [--repo <name>] [--all] <file or glob>...';
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    dir: { type: 'string', multiple: true }, repo: { type: 'string' }, all: { type: 'boolean', default: false }, source: { type: 'string' },
  } });
  const root = projectRoot();
  if (action === 'index' || action === 'check') {
    if (!positionals[0]) throw new UsageError(usage);
    const dir = path.resolve(root, positionals[0]);
    if (action === 'index') { out({ ...adr.writeIndex(dir), template: path.join(PLUGIN_ROOT, adr.TEMPLATE) }); return; }
    const errors = adr.checkAdrDir(dir, { source: values.source });
    out({ valid: !errors.length, errors });
    if (errors.length) process.exitCode = 1;
  } else if (action === 'for-files') {
    if (!values.dir?.length || !positionals.length) throw new UsageError(usage);
    const r = adr.adrsForFiles(values.dir.map((d) => path.resolve(root, d)), positionals, { repo: values.repo, all: values.all });
    out({ files: positionals, adrs: r.adrs.map(({ id, title, status, file, matched }) => ({ id, title, status, file, matched })), errors: r.errors });
  } else throw new UsageError(usage);
};

// ---- compliance

/** compliance scf fetch|lookup: the pinned SCF release in the plugin data dir, used unmodified (docs/compliance/SCF.md). */
async function complianceScf(sub, args) {
  const usage = 'compliance scf fetch [--run <runId>] [--release <r>] | compliance scf lookup <framework|control|SCF id> [--run <runId>] [--release <r>] [--all]';
  if (!['fetch', 'lookup'].includes(sub)) throw new UsageError(usage);
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { run: { type: 'string' }, release: { type: 'string' }, all: { type: 'boolean', default: false } } });
  if (positionals.length !== (sub === 'lookup' ? 1 : 0)) throw new UsageError(usage);
  const dir = values.run ? runCtx(values.run).dir : null;
  const release = values.release ?? compliance.scfRelease(dir ? effectiveOf(dir)?.config : undefined);
  if (release === compliance.scf.OFF) { out({ release, disabled: true, note: 'SCF disabled (compliance.scf.release: off)' }); return; }
  if (sub === 'fetch') { out(await compliance.scf.fetchRelease({ release })); return; }
  const loaded = compliance.scf.loadIfPresent({ release });
  if (!loaded.scf) { out({ release, errors: [loaded.error ?? `SCF ${release} is not downloaded: run "brief2app compliance scf fetch"`] }); process.exitCode = 1; return; }
  const overlay = dir ? readJsonIfExists(artifactPath(dir, compliance.OVERLAY_FILE))?.overlay : null;
  const r = compliance.scfLookup(loaded.scf, positionals[0], { overlay, all: values.all });
  out({ release, ...r, attribution: loaded.scf.attribution });
  if (r.errors) process.exitCode = 1;
}

commands.compliance = async ([action, runId, ...rest]) => {
  if (action === 'scf') return complianceScf(runId, rest);
  const usage = 'compliance applicability|check|scope|agents|evidence <runId> | compliance route <runId> --base <ref> --branch <ref> [--repo <dir>] [--phase <P> --task <id>] | compliance scf fetch|lookup';
  if (!['applicability', 'check', 'scope', 'agents', 'evidence', 'route'].includes(action)) throw new UsageError(usage);
  const { dir, state } = runCtx(runId);
  const eff = effectiveOf(dir);
  const config = eff?.config;
  const profileFile = artifactPath(dir, 'compliance-profile.json');
  const planFile = artifactPath(dir, 'compliance-plan.json');
  if (action === 'applicability') {
    // Before the plan exists: the table's decision per framework from the profile's facts, for the officer to copy.
    const brief = readJsonIfExists(artifactPath(dir, 'brief.json'));
    const profile = readJsonIfExists(profileFile);
    const fw = compliance.frameworksFor({ config, brief, profile });
    if (!fw.all.length) { out({ frameworks: [], note: 'no compliance frameworks in the effective config or the brief' }); return; }
    if (!profile) { out({ frameworks: fw.all, errors: ['compliance-profile.json missing: run the questionnaire first'] }); process.exitCode = 1; return; }
    const results = compliance.applicability({ config, brief, profile, orgDefault: state.mode === 'existing' });
    const file = artifactPath(dir, 'compliance-applicability.json');
    writeJson(file, { version: 1, frameworks: results });
    out({ file, frameworks: results, undetermined: results.filter((r) => r.applies === 'undetermined').map((r) => r.framework),
      profileErrors: validate('compliance-profile.schema.json', profile).errors });
    return;
  }
  // The org's SCF overlay, read once here (it may be remote) into the run's snapshot that the scope and gates read.
  if (['check', 'scope', 'agents'].includes(action)) {
    const o = await compliance.refreshOverlay(dir, config, { projectRoot: projectRoot() });
    if (o.error) { out({ valid: false, errors: [o.error] }); process.exitCode = 1; return; }
  }
  const run = compliance.loadRun(dir, { config });
  if (!run.frameworks.all.length && !fs.existsSync(profileFile) && !fs.existsSync(planFile)) {
    out({ valid: true, frameworks: [], agents: [], note: 'no compliance frameworks in the effective config or the brief' });
    return;
  }
  if (run.errors.length) {
    out({ valid: false, frameworks: run.frameworks.all, errors: run.errors });
    process.exitCode = 1;
    return;
  }
  const { scope, plan, profile } = run;
  const scopeFile = artifactPath(dir, 'compliance-scope.json');
  const applying = scope.frameworks.filter((f) => f.applies).map((f) => f.id);
  const counts = { applicable: scope.controls.filter((c) => c.applicable).length, excluded: scope.controls.filter((c) => !c.applicable).length };
  // Re-evaluation: write the scope computed now and report what changed since the last one.
  const writeScope = () => {
    const diff = compliance.scopeDiff(readJsonIfExists(scopeFile), scope);
    writeJson(scopeFile, scope);
    return diff;
  };
  if (action === 'check') {
    out({ valid: true, frameworks: run.frameworks.all, applying, agents: scope.agents, controls: counts, excluded: compliance.excludedList(scope), inferred: scope.inferred,
      scopeStale: compliance.scopeStale(dir, scope), blockOn: compliance.blockOn(config), requirements: plan.requirements.length, questions: plan.questions,
      undetermined: run.review.undetermined, overrides: run.review.overrides, scf: run.scf });
  } else if (action === 'scope') {
    const diff = writeScope();
    out({ scope: scopeFile, applying, agents: scope.agents, controls: counts, ...diff, excluded: compliance.excludedList(scope),
      next: diff.agentsAdded.length || diff.agentsRemoved.length || diff.newlyApplicable.length ? 'run "compliance agents" so each newly applicable control reaches its domain agent' : 'no change for the agents' });
  } else if (action === 'agents') {
    const diff = writeScope();
    const r = compliance.writeAgents({ projectRoot: projectRoot(), runDir: dir, scope, plan, profile, config });
    out({ ...r, agents: scope.agents, controls: counts, ...diff, next: 'run "profiles validate"; if the session does not list a new agent type, ask the human to reload agents (/agents) once' });
    if (r.errors.length) process.exitCode = 1;
  } else if (action === 'evidence') {
    if (compliance.scopeStale(dir, scope)) {
      out({ written: [], errors: ['compliance-scope.json is out of date: run "compliance agents <run>" first'] });
      process.exitCode = 1;
      return;
    }
    const { files, errors } = compliance.evidenceFiles(dir, scope);
    for (const [name, text] of Object.entries(files)) atomicWrite(artifactPath(dir, name), text);
    out({ written: Object.keys(files).map((n) => artifactPath(dir, n)), errors });
    if (errors.length) process.exitCode = 1;
  } else {
    const { values } = parseArgs({ args: rest, options: { base: { type: 'string' }, branch: { type: 'string' }, repo: { type: 'string' }, phase: { type: 'string' }, task: { type: 'string' } } });
    if (!values.base || !values.branch || [values.base, values.branch].some((r) => r.startsWith('-'))) throw new UsageError(usage);
    const id = /^[A-Za-z0-9_.-]+$/;
    if (Boolean(values.phase) !== Boolean(values.task) || [values.phase, values.task].some((v) => v && (!id.test(v) || v.includes('..')))) throw new UsageError(usage);
    const repo = path.resolve(values.repo || projectRoot());
    const git = (args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const changedFiles = git(['diff', '--name-only', '--no-renames', '-z', `${values.base}...${values.branch}`]).split('\0').filter(Boolean);
    const added = compliance.addedLinesByFile(git(['diff', '--no-renames', '--unified=0', `${values.base}...${values.branch}`]));
    const result = { ...compliance.route(scope, plan, changedFiles, added), changedFiles };
    // With --phase and --task: the route file G3 reads (each routed agent's PR-mode findings are then required).
    const file = values.task ? compliance.writeRoute(dir, { phase: values.phase, task: values.task, base: values.base, branch: values.branch, ...result }) : undefined;
    out({ ...result, ...(file ? { file } : {}) });
  }
};

// ---- scanner findings (SARIF from the CI scanner template)

const SARIF_USAGE = 'sarif fetch <runId> --pr <owner/repo#n> [--workflow <file>] | sarif map <runId> --task <id> --sarif <dir> [--sarif <dir>...] [--phase <P>] [--base <ref> --head <ref>] [--repo <dir>]';

/** The phase of a plan task, or undefined. */
function phaseOfTask(dir, task) {
  const plan = readJsonIfExists(artifactPath(dir, 'plan.json'));
  return plan?.phases?.find((p) => (p.tasks ?? []).some((t) => t.id === task))?.id;
}

/**
 * The org's scanner rule map (compliance.ruleMap), read once per run into R/artifacts/scanner-rule-map.json like the
 * SCF overlay, so later maps read the snapshot; null when none is configured.
 */
async function orgRuleMap(dir, config) {
  const ref = config?.compliance?.ruleMap;
  const file = artifactPath(dir, 'scanner-rule-map.json');
  if (!ref) { fs.rmSync(file, { force: true }); return null; }
  const snap = readJsonIfExists(file);
  if (snap?.ref === ref) return snap.map;
  const text = await loadRefText(parseRef(ref, projectRoot()), { ttlMinutes: config?.cache?.ttlMinutes ?? 60 });
  const map = sarif.parseRuleMap(text.text, `compliance.ruleMap ${ref}`);
  writeJson(file, { ref, sha256: text.sha256, map });
  return map;
}

/** SCF ids per control: the run's compliance-scope.json when present, else the SCF lookup when downloaded, else none. */
function scfOfRun(dir, config) {
  const scope = readJsonIfExists(artifactPath(dir, 'compliance-scope.json'));
  if (scope) return { scfOf: sarif.scfFromScope(scope), source: 'compliance-scope.json' };
  const release = compliance.scfRelease(config);
  if (release === compliance.scf.OFF) return { scfOf: () => [], source: 'off (compliance.scf.release)' };
  const { scf } = compliance.scf.loadIfPresent({ release });
  if (!scf) return { scfOf: () => [], source: 'SCF not downloaded' };
  const overlay = readJsonIfExists(artifactPath(dir, compliance.OVERLAY_FILE))?.overlay ?? null;
  return { scfOf: (id) => (compliance.scfLookup(scf, id, { overlay }).scf ?? []).map((x) => x.id), source: `SCF ${scf.release}` };
}

commands.sarif = async ([action, runId, ...rest]) => {
  if (!['fetch', 'map'].includes(action)) throw new UsageError(SARIF_USAGE);
  const { dir } = runCtx(runId);
  const config = effectiveOf(dir)?.config ?? {};
  const sc = sarif.scannerConfig(config);
  const id = /^[A-Za-z0-9_.-]+$/;
  if (action === 'fetch') {
    const { values } = parseArgs({ args: rest, options: { pr: { type: 'string' }, workflow: { type: 'string', default: sc.workflow } } });
    const m = sarif.PR_KEY.exec(values.pr ?? '');
    if (!m || !/^[A-Za-z0-9_.-]+\.ya?ml$/.test(values.workflow)) throw new UsageError(SARIF_USAGE);
    const target = artifactPath(dir, path.join('sarif', `${m[1].replace('/', '-')}-${m[2]}`));
    const r = sarif.fetchSarif({ pr: values.pr, dir: target, workflow: values.workflow });
    out({ ...r, next: r.pending ? 'wait for the scan workflow to complete on this head' : `run "sarif map ${runId} --task <id> --sarif ${target}"` });
    return;
  }
  const { values } = parseArgs({ args: rest, options: {
    task: { type: 'string' }, phase: { type: 'string' }, sarif: { type: 'string', multiple: true }, base: { type: 'string' }, head: { type: 'string' }, repo: { type: 'string' },
  } });
  if (!values.task || !values.sarif?.length || !id.test(values.task) || values.task.includes('..')) throw new UsageError(SARIF_USAGE);
  if (Boolean(values.base) !== Boolean(values.head) || [values.base, values.head].some((r) => r?.startsWith('-'))) throw new UsageError(`${SARIF_USAGE} (--base and --head go together)`);
  const phase = values.phase ?? phaseOfTask(dir, values.task);
  if (!phase || !id.test(phase) || phase.includes('..')) throw new UsageError(`${SARIF_USAGE} (task ${values.task} is not in plan.json: pass --phase)`);
  const repo = path.resolve(values.repo || projectRoot());
  const git = (args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const inputs = sarif.scanInputs(values.sarif.map((d) => path.resolve(d)));
  const logs = [];
  const readErrors = [];
  for (const file of inputs.sarif) {
    try { logs.push({ file, doc: JSON.parse(fs.readFileSync(file, 'utf8')) }); } catch (err) { readErrors.push(`${file}: ${err.message}`); }
  }
  const org = await orgRuleMap(dir, config);
  const { scfOf, source: scfSource } = scfOfRun(dir, config);
  const rules = sarif.ruleMetadataFrom(inputs.rules);
  readErrors.push(...rules.errors);
  const body = sarif.mapSarif(logs, { enabled: sc.enabled, org, scfOf, ruleMetadata: rules.metadata, repoRoot: repo, failOn: sc.failOn });
  const hunksPath = sarif.hunksFile(dir, phase, values.task);
  // Read-only: git diff base...head, and only the hunks that hold a finding's lines are kept.
  const diff = values.base ? git(['diff', '--no-renames', '--no-color', `${values.base}...${values.head}`]) : '';
  const hunks = values.base ? sarif.cutHunks(diff, body.findings) : '';
  const head = values.head ? git(['rev-parse', '--verify', `${values.head}^{commit}`]).trim() : inputs.fetch?.head ?? null;
  const { errors, ...rest2 } = body;
  const report = {
    version: 1, task: values.task, phase, ...(inputs.fetch?.pr ? { pr: inputs.fetch.pr } : {}), head, ...(values.base ? { base: values.base } : {}),
    ...rest2, failOn: sc.failOn, hunks: hunksPath, ...(errors.length || readErrors.length ? { errors: [...readErrors, ...errors] } : {}),
  };
  assertValid('scanner-findings.schema.json', report, 'scanner findings');
  atomicWrite(hunksPath, hunks);
  const file = sarif.findingsFile(dir, phase, values.task);
  writeJson(file, report);
  out({ file, hunks: hunksPath, head, tools: report.tools, findings: report.findings.length, domains: report.domains, failing: report.failing, unmapped: report.unmapped,
    scf: scfSource, claudeSecurity: sarif.claudeSecurityStatus(config, runtime()), ...(report.errors ? { errors: report.errors } : {}) });
};

// ---- ports

commands.port = async ([runId, taskId, ...rest]) => {
  const { dir } = runCtx(runId);
  const usage = 'port <runId> <taskId> [--name api --name e2e ...] [--avoid 4200,4201] [--release]';
  if (!taskId || taskId.startsWith('-')) throw new UsageError(usage);
  const { values } = parseArgs({ args: rest, options: { release: { type: 'boolean', default: false }, avoid: { type: 'string', default: '' }, name: { type: 'string', multiple: true } } });
  const file = artifactPath(dir, 'ports.json');
  if (values.release) {
    const r = await ports.releaseTask(file, taskId);
    out({ taskId, released: r.port, ...(Object.keys(r.ports).length ? { releasedPorts: r.ports } : {}) });
    return;
  }
  const avoid = values.avoid.split(',').map((p) => p.trim()).filter(Boolean).map(Number);
  if (avoid.some((p) => !Number.isInteger(p))) throw new UsageError('--avoid takes comma-separated port numbers');
  out(values.name?.length ? await ports.reservePorts(file, taskId, values.name, { avoid }) : await ports.reservePort(file, taskId, { avoid }));
};

// ---- agents health (continuous delivery flow): stall detection from transcripts and the agents registry, no LLM; registry only without transcripts

const HEALTH_OPTIONS = {
  'stale-minutes': { type: 'string', default: String(agentHealth.HEALTH_DEFAULTS.staleMinutes) },
  'within-hours': { type: 'string', default: String(agentHealth.HEALTH_DEFAULTS.withinHours) },
  session: { type: 'string' },
  transcripts: { type: 'string' },
};

/** agents-health settings from parsed options; the session defaults to the run lock's owner. */
function healthOptions(dir, values, usage) {
  const staleMinutes = Number(values['stale-minutes']);
  const withinHours = Number(values['within-hours']);
  if (!(staleMinutes > 0) || !(withinHours > 0)) throw new UsageError(usage);
  const session = values.session || readJsonIfExists(path.join(dir, 'lock'))?.session || process.env.B2A_SESSION;
  return { projectRoot: projectRoot(), session, transcriptsDir: values.transcripts, cacheFile: artifactPath(dir, 'agents-health-state.json'), registryFile: registry.registryFile(dir), staleMinutes, withinHours };
}

commands['agents-health'] = async ([runId, ...rest]) => {
  const { dir } = runCtx(runId);
  const usage = 'agents-health <runId> [--stale-minutes 30] [--within-hours 6] [--session <id>] [--transcripts <dir>]';
  const { values } = parseArgs({ args: rest, options: HEALTH_OPTIONS });
  out(runtime().agentsHealth(healthOptions(dir, values, usage)));
};

// ---- running-agents registry (runtime-neutral): who runs which task, for the delivery manager and agents-health

const AGENTS_USAGE = 'agents start <runId> <taskId> --agent-id <id> --role <role> [--lane <l>] [--phase <p>] [--worktree <dir>] | agents stop <runId> --agent-id <id> | agents list <runId>'
  + ' | agents status [<runId>] [--global] | agents refresh [<runId>] [--dry-run] [--force] [--prune] [--global] | agents write-developer <runId> --repo <repo> --description <text> --preamble-file <file> [--kind developer|migration] [--force]';

/** `agents status|refresh|write-developer`: generated agents and skills against the plugin and the run (ADR-034). */
async function agentsSync(action, positionals, values) {
  const root = projectRoot();
  const run = positionals[0] ?? null;
  const dir = run ? runCtx(run).dir : null;
  const config = dir ? effectiveOf(dir)?.config ?? null : await agentSync.loadConfig({ root });
  if (action === 'write-developer') {
    if (!run || !values.repo || !values.description || !values['preamble-file']) throw new UsageError(AGENTS_USAGE);
    const kind = values.kind ?? 'developer';
    if (!Object.hasOwn(lane.LANES, kind)) throw new UsageError(`--kind must be developer or migration; ${AGENTS_USAGE}`);
    const role = kind === 'migration' ? impact.migrationRole(values.repo) : impact.developerRole(values.repo);
    const collision = impact.roleCollisions([values.repo])[0];
    if (collision) throw new Error(collision);
    const r = agentSync.writeLaneDeveloper({
      root, run, role, description: values.description, preamble: fs.readFileSync(path.resolve(root, values['preamble-file']), 'utf8'), config, rt: runtime(), force: values.force, laneId: kind, repo: values.repo,
    });
    out({ ...r, role, next: r.errors ? undefined : 'run "profiles validate"; if the session does not list the new agent type, ask the human to reload agents (/agents) once' });
    if (r.errors) process.exitCode = 1;
    return;
  }
  const opts = { root, run, config, global: values.global };
  if (action === 'status') { out(agentSync.status(opts)); return; }
  const extensionDir = config?.extensions?.agentProfiles ? await fetchProfileDir(config.extensions.agentProfiles, { projectRoot: root }).catch(() => undefined) : undefined;
  const r = agentSync.refresh({ ...opts, extensionDir, dryRun: values['dry-run'], force: values.force, prune: values.prune });
  out({ ...r, summary: agentSync.summary(r) });
  if (r.errors.length) process.exitCode = 1;
}

// ---- lessons: what developer-type agents learned from reviews (ADR-035); the only writer of .brief2app/lessons

commands.lessons = async ([action, ...rest]) => {
  const usage = 'lessons add <role> --lesson "<one rule>" --evidence <PR thread URL | finding:<id> | run:<run-id>> [--evidence ...] | lessons list [<role>] [--retired] | lessons show <role> | lessons remove <role> <lessonId> [--reason <text>] | lessons ack <role>   (a person accepts a lessons file that was edited outside this command)';
  if (!['ack', 'add', 'list', 'show', 'remove'].includes(action)) throw new UsageError(usage);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    lesson: { type: 'string' }, evidence: { type: 'string', multiple: true }, reason: { type: 'string' }, retired: { type: 'boolean', default: false },
  } });
  const root = projectRoot();
  const [role, id] = positionals;
  if (action === 'list') {
    if (positionals.length > 1) throw new UsageError(usage);
    out({ lessons: lessons.list(root, role ?? null).map((d) => (values.retired ? d : { ...d, retired: d.retired.length })) });
    return;
  }
  if (!role) throw new UsageError(usage);
  if (action === 'show') {
    if (id) throw new UsageError(usage);
    process.stdout.write(lessons.render(root, role));
    return;
  }
  if (action === 'ack') {
    if (id) throw new UsageError(usage);
    out({ role, ...await lessons.acknowledge(root, role) });
    return;
  }
  if (action === 'remove') {
    if (!id || positionals.length > 2) throw new UsageError(usage);
    out(await lessons.remove(root, role, id, { reason: values.reason }));
    return;
  }
  if (positionals.length > 1 || !values.lesson) throw new UsageError(usage);
  try {
    const added = await lessons.add(root, role, { lesson: values.lesson, evidence: values.evidence ?? [] });
    st.ensureGitignore(root);
    out({ role, ...added });
  } catch (err) {
    if (!(err instanceof lessons.LessonRejected)) throw err;
    out({ role, action: 'rejected', errors: err.errors, next: 'reword the lesson as one concise rule of coding practice with evidence, or leave it out' });
    process.exitCode = 1;
  }
};

commands.agents = async ([action, ...rest]) => {
  if (!['start', 'stop', 'list', 'status', 'refresh', 'write-developer'].includes(action)) throw new UsageError(AGENTS_USAGE);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    'agent-id': { type: 'string' }, role: { type: 'string' }, lane: { type: 'string' }, phase: { type: 'string' }, worktree: { type: 'string' },
    global: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false }, force: { type: 'boolean', default: false }, prune: { type: 'boolean', default: false },
    repo: { type: 'string' }, description: { type: 'string' }, 'preamble-file': { type: 'string' }, kind: { type: 'string' },
  } });
  if (['status', 'refresh', 'write-developer'].includes(action)) return agentsSync(action, positionals, values);
  const { dir } = runCtx(positionals[0]);
  const file = registry.registryFile(dir);
  if (action === 'list') {
    out(registry.readRegistry(file));
    return;
  }
  if (!values['agent-id']) throw new UsageError(AGENTS_USAGE);
  if (action === 'stop') {
    out({ agentId: values['agent-id'], stopped: await registry.stopAgent(file, values['agent-id']) });
    return;
  }
  const taskId = positionals[1];
  if (!taskId || !values.role || positionals.length > 2) throw new UsageError(AGENTS_USAGE);
  const gate = await setup.gate({ root: projectRoot(), config: effectiveOf(dir)?.config ?? null });
  if (gate.why) throw new Error(`no new agent: ${gate.why}`);
  const entry = await registry.startAgent(file, { agentId: values['agent-id'], taskId, role: values.role, lane: values.lane, phase: values.phase, worktree: values.worktree });
  out({ agentId: values['agent-id'], ...entry });
};

// ---- setup migrations and the runtime mirror (ADR-036)

const SETUP_USAGE = 'setup status [--user-org-config <ref>] | setup org-config [--forget] | setup migrate [--dry-run] | setup rollback <backup>';

/**
 * Which org config a new run would use in this workspace and where it comes from, the one remembered from an earlier --org-config, and
 * which config the status values come from (an active run keeps its own).
 */
function orgConfigInEffect(root, { userConfigPath }) {
  const warnings = [];
  const source = findOrgSource({ userConfigPath, projectRoot: root, warnings });
  const remembered = orgMemory.recall(root);
  const runId = st.getActiveRun(root);
  const own = runId ? effectiveOf(st.runDir(root, runId)) : null;
  return {
    statusConfig: own?.config
      ? { from: 'activeRun', runId, sources: own.sources.filter((x) => x.layer !== 'defaults').map((x) => ({ layer: x.layer, ref: x.ref })), note: 'setup values (such as autoMigrate) come from the active run, which keeps the org config it started with; inEffect is what a new run would use' }
      : { from: 'workspace' },
    inEffect: source ? { layer: source.layer, ref: source.ref } : null,
    remembered: remembered ? { ...remembered, exists: orgMemory.present(remembered), file: path.join(root, orgMemory.MEMORY_FILE) } : null,
    precedence: [...ORG_LAYERS, 'managed'],
    warnings,
  };
}

commands.setup = async ([action, ...rest]) => {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { 'dry-run': { type: 'boolean', default: false }, 'user-org-config': { type: 'string' }, forget: { type: 'boolean', default: false } } });
  const root = projectRoot();
  if (action === 'org-config' && !positionals.length && !values['dry-run']) {
    const forgot = values.forget ? orgMemory.forget(root) : undefined;
    out({ ...orgConfigInEffect(root, { userConfigPath: values['user-org-config'] }), ...(forgot === undefined ? {} : { forgot }) });
    return;
  }
  const config = await agentSync.loadConfig({ root, userConfigPath: values['user-org-config'] });
  if (action === 'status' && !positionals.length) {
    out({ ...await setup.status({ root, config }), plugin: pluginVersion(), package: { ...packageInfo(), active: hosts().some((h) => h.packageActive()) }, opencodeInstalls: hosts().map((h) => h.installStatus?.(root)).filter(Boolean), autoMigrate: setup.autoMigrate(config), orgConfig: orgConfigInEffect(root, { userConfigPath: values['user-org-config'] }), running: setup.runningAgents(root), backups: setup.backups(root) });
  } else if (action === 'migrate' && !positionals.length) {
    const r = await setup.migrate({ root, config, dryRun: values['dry-run'] });
    out({ ...r, summary: setup.summary(r) });
    if (r.status === 'failed') process.exitCode = 1;
  } else if (action === 'rollback' && positionals.length === 1 && !values['dry-run']) {
    out(setup.rollback({ root, ts: positionals[0] }));
  } else throw new UsageError(SETUP_USAGE);
};

commands.runtimes = async ([action, ...rest]) => {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { 'dry-run': { type: 'boolean', default: false } } });
  if (!['sync', 'status'].includes(action) || positionals.length || (action === 'status' && values['dry-run'])) throw new UsageError('runtimes sync [--dry-run] | runtimes status');
  const root = projectRoot();
  const config = await agentSync.loadConfig({ root });
  const r = runtimesSync.sync({ root, dryRun: action === 'status' || values['dry-run'], models: config?.agents?.models, tiers: config?.agents?.tiers });
  out({ ...r, summary: runtimesSync.summary(r) });
};

// ---- PR watcher and digest (continuous delivery flow): read-only GraphQL polling, no LLM

/** The watcher's config from the run's effective config: `cicd.prWatch`, `merge.requireApprovalOnHead` and `proof`. */
function prWatchConfigOf(dir) {
  const config = effectiveOf(dir)?.config || {};
  return { prWatch: config.cicd?.prWatch, requireApprovalOnHead: config.merge?.requireApprovalOnHead === true, proof: config.proof };
}

/**
 * `lessons:` lines for the watcher and the digest: lessons added after the last digest of this run (the run's start before the
 * first one) up to a cutoff taken before they are read. `markSeen()` records that cutoff as the new point; the digest calls it
 * only after it has been shown, so a failed poll shows the same lessons next time and one added meanwhile is never skipped.
 */
function lessonLines(dir, state) {
  const seen = artifactPath(dir, 'lessons-seen.json');
  const until = new Date().toISOString();
  const r = lessons.digestLines(projectRoot(), { since: readJsonIfExists(seen)?.at ?? state?.createdAt ?? null, until });
  return { lines: r.lines, markSeen: () => writeJson(seen, { at: until }) };
}

commands['watch-prs'] = async ([runId, ...rest]) => {
  const { dir, state } = runCtx(runId);
  const usage = 'watch-prs <runId> [--interval-sec 120] [--max-minutes 360] [--max-failures 5] [--no-agents-health] [--stale-minutes 30]';
  const config = prWatchConfigOf(dir);
  const { values } = parseArgs({ args: rest, options: {
    'interval-sec': { type: 'string', default: String(config.prWatch?.intervalSec ?? prWatch.WATCH_DEFAULTS.intervalSec) },
    'max-minutes': { type: 'string', default: String(prWatch.WATCH_DEFAULTS.maxMinutes) },
    'max-failures': { type: 'string', default: String(prWatch.WATCH_DEFAULTS.maxFailures) },
    'no-agents-health': { type: 'boolean', default: false },
    ...HEALTH_OPTIONS,
  } });
  const intervalSec = Number(values['interval-sec']);
  const maxMinutes = Number(values['max-minutes']);
  const maxFailures = Number(values['max-failures']);
  if (!(intervalSec > 0) || !(maxMinutes > 0) || !Number.isInteger(maxFailures) || maxFailures < 1) throw new UsageError(usage);
  const log = (msg) => process.stderr.write(`watch-prs: ${msg}\n`);
  const hOpts = healthOptions(dir, values, usage);
  const health = values['no-agents-health'] ? null : () => runtime().agentsHealth(hOpts);
  const warnings = [...await sessionWarnings({ root: projectRoot(), run: runId, config: effectiveOf(dir)?.config ?? null }), ...lessonLines(dir, state).lines];
  for (const w of warnings) log(w);
  const { code, result } = await prWatch.watch({ runDir: dir, intervalSec, maxMinutes, maxFailures, log, health, config, warnings });
  out(result);
  process.exitCode = code;
};

commands['pr-digest'] = async ([runId, ...rest]) => {
  const { dir, state } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { json: { type: 'boolean', default: false } } });
  const lesson = lessonLines(dir, state);
  const warnings = [...await sessionWarnings({ root: projectRoot(), run: runId, config: effectiveOf(dir)?.config ?? null }), ...lesson.lines];
  const poll = await prWatch.pollOnce({ runDir: dir, config: prWatchConfigOf(dir), warnings });
  const digest = poll.digest ?? { generatedAt: new Date().toISOString(), prs: [], nextMerge: [], ...(warnings.length ? { warnings } : {}) };
  if (values.json) out(digest);
  else process.stdout.write(`${prDigest.digestLines(digest).join('\n')}\n`);
  lesson.markSeen();
};

/** The run's GitHub account: `cicd.prWatch.selfLogin`, else `merge-order.json` `selfLogin`. */
const runSelfLogin = (dir) => prWatchConfigOf(dir).prWatch?.selfLogin ?? readJsonIfExists(artifactPath(dir, 'merge-order.json'))?.selfLogin ?? null;

commands['pr-threads'] = async ([runId, key, ...rest]) => {
  const usage = 'pr-threads <runId> <owner/repo#n>';
  if (!key || rest.length || !prThreads.parsePrKey(key)) throw new UsageError(usage);
  const { dir } = runCtx(runId);
  const r = await prThreads.checkThreads({ runDir: dir, key, selfLogin: runSelfLogin(dir) });
  out(r);
  if (r.open || !r.complete) process.exitCode = prThreads.EXIT_UNANSWERED;
};

/** Lowercase owner/repo of the improvement target and fork: improve.json, else the selfImprove target of the run's config. */
function improveReposOf(dir) {
  const repos = new Set();
  const imp = readJsonIfExists(path.join(dir, 'improve.json')) || {};
  for (const r of [imp.target, imp.fork]) if (r) repos.add(String(r).toLowerCase());
  const si = effectiveOf(dir)?.config?.selfImprove;
  if (si && (si.mode ?? 'on') === 'on') {
    try { const r = resolveTarget({ orgTarget: si.target }).repo; if (r) repos.add(r.toLowerCase()); } catch { /* no target resolved */ }
  }
  return repos;
}

commands['resolve-thread'] = async ([runId, key, target, ...rest]) => {
  const usage = 'resolve-thread <runId> <owner/repo#n> <threadId|rootCommentId> --reason "<accepted: ...>"';
  if (!key || !target || target.startsWith('-') || !prThreads.parsePrKey(key)) throw new UsageError(usage);
  const { values } = parseArgs({ args: rest, options: { reason: { type: 'string' } } });
  if (!values.reason?.trim()) throw new UsageError(usage);
  const { dir } = runCtx(runId);
  out(await prThreads.resolveThread({ runDir: dir, key, target, reason: values.reason, selfLogin: runSelfLogin(dir), improveRepos: improveReposOf(dir) }));
};

// ---- proof of a change (ADR-033, docs/PROOF.md): a verification-report pull request artifact for the PR head

const parseTypes = (v, usage) => {
  const types = String(v ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  if (!types.length || types.some((t) => !PROOF_TYPES.includes(t))) throw new UsageError(`--type takes ${PROOF_TYPES.join(', ')} (comma separated); ${usage}`);
  return types;
};

commands.proof = async ([action, ...args]) => {
  const usage = 'proof template --type ui,api,script,ci | proof install | proof enable <runId> | proof capture <runId> <owner/repo#n> --test "<command>" --worktree <head worktree> [--base <ref>] [--screenshots <dir>] [--title "<part title>"] [--evidence-test <file> --into <path>] [--no-behaviour-change] [--setup "<ui real-backend setup>"] [--fault "<browser-side fault>"] [--timeout-sec <n>] [--lines <n>] | proof publish <runId> <owner/repo#n> --report <md> --type ui,api,script,ci [--attach <file>]... [<file>...] [--repo <worktree> [--base <ref>]] [--no-install] | proof check <runId> [<owner/repo#n>] [--head <sha>]';
  if (action === 'template') {
    const { values } = parseArgs({ args, options: { type: { type: 'string' } } });
    process.stdout.write(`${reportTemplate(parseTypes(values.type, usage))}\n`);
    return;
  }
  if (action === 'install') {
    out(await proofPublish.installExtension());
    return;
  }
  if (action === 'enable') {
    // a run frozen before proof existed (no proof key): record proof in its effective config (DECISIONS, ADR-033)
    const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
    if (positionals.length !== 1) throw new UsageError(usage);
    const { dir } = runCtx(positionals[0]);
    const file = path.join(dir, 'effective-config.json');
    const current = effectiveOf(dir);
    if (!current) throw new Error(`no effective-config.json in run ${positionals[0]}`);
    const { effective, changed } = enableProof(current);
    if (changed) writeJson(file, assertValid('effective-config.schema.json', effective, 'effective-config'));
    const cfg = proofConfig(effective.config.proof);
    out({ changed, required: cfg.required, provenance: effective.provenance?.proof ?? null });
    return;
  }
  if (action === 'capture') {
    // the Before and after evidence, captured by the CLI, never typed or drawn (ADR-033, human rules 2027-01-01)
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
      test: { type: 'string' }, worktree: { type: 'string' }, base: { type: 'string' }, screenshots: { type: 'string' }, title: { type: 'string' },
      'evidence-test': { type: 'string' }, into: { type: 'string' }, 'no-behaviour-change': { type: 'boolean', default: false },
      'timeout-sec': { type: 'string' }, lines: { type: 'string' }, setup: { type: 'string' }, fault: { type: 'string' },
    } });
    const [runId, key, ...more] = positionals;
    if (!runId || !key || more.length || !prThreads.parsePrKey(key) || !values.test || !values.worktree) throw new UsageError(usage);
    const { dir } = runCtx(runId);
    const worktree = path.resolve(values.worktree);
    let base = values.base;
    if (!base) {
      // the PR's base branch tip
      const p = prThreads.parsePrKey(key);
      const { baseRefName } = JSON.parse(execFileSync('gh', ['pr', 'view', String(p.number), '--repo', p.repo, '--json', 'baseRefName'], { encoding: 'utf8' }));
      execFileSync('git', ['-C', worktree, 'fetch', '-q', 'origin', baseRefName], { stdio: ['ignore', 'pipe', 'pipe'] });
      base = `origin/${baseRefName}`;
    }
    const num = (v, d) => (v === undefined ? d : Number(v));
    out(await proofCapture.captureProof({
      runDir: dir, key, test: values.test, worktree, base, title: values.title ?? null, screenshots: values.screenshots ?? null,
      evidenceTest: values['evidence-test'] ?? null, into: values.into ?? null, noBehaviourChange: values['no-behaviour-change'],
      setup: values.setup ?? null, fault: values.fault ?? null, timeoutSec: num(values['timeout-sec'], proofCapture.CAPTURE_DEFAULTS.timeoutSec), lines: num(values.lines, proofCapture.CAPTURE_DEFAULTS.lines),
    }));
    return;
  }
  if (!['publish', 'check'].includes(action)) throw new UsageError(usage);
  const [runId, ...rest] = args;
  const { dir } = runCtx(runId);
  const cfg = proofConfig(effectiveOf(dir)?.config?.proof);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    report: { type: 'string' }, type: { type: 'string' }, attach: { type: 'string', multiple: true }, repo: { type: 'string' }, base: { type: 'string' },
    head: { type: 'string' }, 'no-install': { type: 'boolean', default: false },
  } });
  const [key, ...more] = positionals;
  if (key && !prThreads.parsePrKey(key)) throw new UsageError(usage);
  if (action === 'check') {
    if (more.length) throw new UsageError(usage);
    if (values.head && !key) throw new UsageError(`--head needs a PR; ${usage}`);
    const results = key ? [await proofPublish.checkProof({ key, cfg, head: values.head ?? null })] : await proofPublish.checkRun({ runDir: dir, cfg });
    out(key ? results[0] : { required: cfg.required, legacy: cfg.legacy, prs: results });
    if (results.some((r) => r.state === 'route')) process.exitCode = proofPublish.EXIT_PROOF_ROUTE;
    else if (results.some((r) => r.state === 'wait')) process.exitCode = proofPublish.EXIT_PROOF_WAIT;
    return;
  }
  if (!key || !values.report) throw new UsageError(usage);
  const result = await proofPublish.publishProof({
    runDir: dir, key, reportFile: values.report, attach: [...(values.attach || []), ...more], types: parseTypes(values.type, usage),
    repoDir: values.repo ? path.resolve(values.repo) : null, base: values.base ?? null, cfg, install: !values['no-install'],
  });
  out(result);
  if (result.blocked) process.exitCode = proofPublish.EXIT_PROOF_WAIT;
};

// ---- budget

commands.budget = async ([action, runId, ...rest]) => {
  const { dir, state } = runCtx(runId);
  const eff = effectiveOf(dir);
  if (action === 'status') {
    out(budget.check(dir, { budgets: eff?.config?.budgets, overrides: state.budgetOverrides, phase: state.currentPhase }));
  } else if (action === 'raise') {
    const { values } = parseArgs({ args: rest, options: { 'run-usd': { type: 'string' }, 'phase-usd': { type: 'string' }, comment: { type: 'string' } } });
    const o = { ...(state.budgetOverrides || {}) };
    if (values['run-usd']) o.perRunUsdMax = Number(values['run-usd']);
    if (values['phase-usd']) o.perPhaseUsdMax = Number(values['phase-usd']);
    if (Object.values(o).some((x) => !(x > 0))) throw new UsageError('budget values must be positive numbers');
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(budget.ledgerPath(dir))) fs.writeFileSync(budget.ledgerPath(dir), '');
    ap.recordDecision(dir, { gate: 'BUDGET', decision: 'approve', comments: values.comment || 'budget raised', data: o });
    state.budgetOverrides = o;
    // Unblock only if spend fits under both limits with the new overrides.
    const c = budget.check(dir, { budgets: eff?.config?.budgets, overrides: o, phase: state.currentPhase });
    if (state.blockedReason === 'budget' && c.level !== 'stop') { state.status = 'running'; delete state.blockedReason; }
    st.saveState(dir, state);
    out({ budgetOverrides: o, level: c.level, messages: c.messages, status: state.status });
  } else if (action === 'record') {
    // Manual/headless usage entry (e.g. from an agent's own usage report, such as `claude -p --output-format json`).
    const { values } = parseArgs({ args: rest, options: {
      role: { type: 'string' }, model: { type: 'string' }, in: { type: 'string' }, out: { type: 'string' }, phase: { type: 'string' },
      task: { type: 'string' }, 'agent-id': { type: 'string' }, 'cache-read': { type: 'string' }, 'cache-write': { type: 'string' }, usd: { type: 'string' },
    } });
    const opt = (k, v) => (v === undefined ? {} : { [k]: v });
    out(budget.record(dir, {
      role: values.role, model: values.model, inputTokens: Number(values.in), outputTokens: Number(values.out),
      ...opt('phase', values.phase), ...opt('taskId', values.task), ...opt('agentId', values['agent-id']),
      ...opt('cacheReadTokens', values['cache-read'] === undefined ? undefined : Number(values['cache-read'])),
      ...opt('cacheWriteTokens', values['cache-write'] === undefined ? undefined : Number(values['cache-write'])),
      ...opt('usd', values.usd === undefined ? undefined : Number(values.usd)),
      runtime: runtime().id,
    }));
  } else throw new UsageError('budget status|raise|record <runId>');
};

// ---- cost, telemetry and models (ADR-026)

commands.cost = async ([action, runId]) => {
  if (action !== 'report') throw new UsageError('cost report <runId>');
  const { dir, state } = runCtx(runId);
  const eff = effectiveOf(dir);
  const rt = runtime();
  const selection = selectSources({ rt, telemetry: eff?.config?.telemetry });
  const report = buildReport({
    runDir: dir, runId, runtime: rt.id, sources: selection.sources.map((s) => s.id),
    budget: budget.check(dir, { budgets: eff?.config?.budgets, overrides: state.budgetOverrides, phase: state.currentPhase }),
  });
  writeJson(reportFile(dir), assertValid('cost-report.schema.json', report));
  out({ file: reportFile(dir), notes: selection.notes, totals: report.totals, prs: { merged: report.prs.merged, runUsdPerMergedPr: report.prs.runUsdPerMergedPr, taskUsdPerMergedPr: report.prs.taskUsdPerMergedPr }, attribution: report.attribution });
};

commands.telemetry = async ([action, runId, ...rest]) => {
  if (action !== 'env') throw new UsageError('telemetry env <runId> [--phase P] [--task T] [--role R] [--shell]');
  const { dir } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { phase: { type: 'string' }, task: { type: 'string' }, role: { type: 'string' }, shell: { type: 'boolean', default: false } } });
  const telemetry = effectiveOf(dir)?.config?.telemetry ?? {};
  const { env, supported, reason } = telemetryEnvFor({ rt: runtime(), telemetry, tags: { run: runId, phase: values.phase, task: values.task, role: values.role } });
  if (!supported) process.stderr.write(`brief2app: telemetry env: unsupported: ${reason}\n`);
  // The headers value is never printed: --shell refers to the named variable, JSON leaves it out.
  const headersEnv = Object.keys(env).length ? headersEnvName(telemetry) : null;
  if (headersEnv && !process.env[headersEnv]) process.stderr.write(`brief2app: telemetry env: ${headersEnv} is not set, so the export sends no headers\n`);
  if (values.shell) {
    const lines = shellLines(env, { headersEnv });
    if (lines.length) process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }
  if (headersEnv) process.stderr.write(`brief2app: telemetry env: set OTEL_EXPORTER_OTLP_HEADERS from $${headersEnv} at launch (not printed)\n`);
  out(env);
};

commands.models = async ([runId, ...rest]) => {
  const { dir, state } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { role: { type: 'string' }, phase: { type: 'string' } } });
  const eff = effectiveOf(dir);
  const { profiles } = await profileCatalog(eff);
  const { models = {}, tiers = {} } = eff?.config?.agents || {};
  const rt = runtime();
  const rows = modelTable({ profiles, models, tiers, modelFor: rt.modelFor });
  if (!values.role) {
    out({ runtime: rt.id, tiers: { ...DEFAULT_TIERS, ...tiers }, models: rows });
    return;
  }
  const row = rows.find((r) => r.role === values.role) ?? rt.modelFor(values.role, { profiles, models, tiers, detail: true });
  const maxBudgetUsd = budget.remaining(dir, { budgets: eff?.config?.budgets, overrides: state.budgetOverrides, phase: values.phase ?? state.currentPhase });
  const args = rt.headlessArgs({ model: row.model, maxBudgetUsd: maxBudgetUsd ?? undefined });
  out({ runtime: rt.id, ...row, maxBudgetUsd, headlessArgs: args ?? unsupportedIn(rt.id, 'headlessLaunch', 'headless launch flags') });
};

// ---- status / finish

commands.status = async ([runId]) => {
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

commands.finish = async ([runId, ...rest]) => {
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

// ---- config

commands.config = async ([action, ...rest]) => {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { 'org-config': { type: 'string' }, 'user-org-config': { type: 'string' }, force: { type: 'boolean', default: false } } });
  const root = projectRoot();
  if (action === 'show') {
    const eff = await resolveConfig({ projectRoot: root, flag: values['org-config'], userConfigPath: values['user-org-config'] });
    out(eff);
  } else if (action === 'validate') {
    const file = positionals[0];
    if (file) {
      const data = validateLayer(parseYamlSafe(fs.readFileSync(file, 'utf8'), file), file, { project: path.basename(file) === 'project-config.yaml' });
      out({ valid: true, file, keys: Object.keys(data) });
    } else {
      const eff = await resolveConfig({ projectRoot: root, flag: values['org-config'], userConfigPath: values['user-org-config'] });
      out({ valid: true, sources: eff.sources, conflicts: eff.conflicts, warnings: eff.warnings });
    }
  } else if (action === 'init') {
    const dest = path.join(root, '.brief2app', 'org-config.yaml');
    if (fs.existsSync(dest) && !values.force) throw new Error(`${dest} exists (use --force to overwrite)`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(PLUGIN_ROOT, 'templates', 'org-config.example.yaml'), dest);
    out({ created: dest });
  } else if (action === 'migrate') {
    const file = positionals[0];
    if (!file) throw new UsageError('config migrate <file>');
    const r = migrate(parseYamlSafe(fs.readFileSync(file, 'utf8'), file));
    if (r.changed) {
      const text = fs.readFileSync(file, 'utf8');
      atomicWrite(file, `schemaVersion: ${r.config.schemaVersion}\n${text.replace(/^schemaVersion:.*\n/m, '')}`);
    }
    out({ file, changed: r.changed, schemaVersion: r.config.schemaVersion });
  } else throw new UsageError('config show|validate|init|migrate');
};

// ---- profiles

commands.profiles = async ([action]) => {
  const root = projectRoot();
  const r = await profileCatalog(await resolveConfig({ projectRoot: root }));
  if (action === 'list') out({ profiles: Object.values(r.profiles).map((p) => ({ name: p.name, origin: p.origin, tier: p.x.tier, model: p.frontmatter.model })), warnings: r.warnings, errors: r.errors });
  else if (action === 'validate') {
    out({ valid: !r.errors.length, errors: r.errors, warnings: r.warnings });
    if (r.errors.length) process.exitCode = 1;
  } else throw new UsageError('profiles list|validate');
};

// ---- opencode

commands.opencode = async ([action, ...rest]) => {
  const usage = 'opencode install [--project <dir> | --global] [--user-org-config <ref>] [--self-improve off|local|on] [--dry-run] | opencode uninstall [--project <dir> | --global] [--dry-run]';
  if (!['install', 'uninstall'].includes(action)) throw new UsageError(usage);
  const { values } = parseArgs({ args: rest, options: {
    project: { type: 'string' }, global: { type: 'boolean', default: false }, 'user-org-config': { type: 'string' }, 'self-improve': { type: 'string' }, 'dry-run': { type: 'boolean', default: false },
  } });
  if (values.global && values.project) throw new UsageError(`--global and --project exclude each other; ${usage}`);
  if (action === 'uninstall' && (values['user-org-config'] || values['self-improve'])) throw new UsageError(`uninstall takes no install options; ${usage}`);
  if (values['self-improve'] && !['off', 'local', 'on'].includes(values['self-improve'])) throw new UsageError(`--self-improve must be off, local or on; ${usage}`);
  const root = path.resolve(values.project ?? projectRoot());
  const base = opencodeInstall.installBase({ project: root, global: values.global });
  if (action === 'uninstall') {
    const r = opencodeInstall.uninstall(base, { dryRun: values['dry-run'] });
    const pointer = path.join(base, ...opencodeInstall.POINTER_KEY.split('/'));
    const next = !r.found ? 'no file-copy install here'
      : !r.manifest ? `the install manifest (${opencodeInstall.MANIFEST}) is missing, so only the pointer plugin could be judged${r.kept.length ? `: it is not exactly what brief2app generates, so it stays; delete ${pointer} yourself if it is the install's, then restart opencode` : ' (it is exactly the generated one, which nobody can have edited)'}. The agents, skills and commands the install copied cannot be told from your own files without the manifest and stay: delete the ones you no longer want by hand (the files named brief2app-* and the agents it listed)${r.kept.length ? '' : '; restart opencode'}`
      : r.kept.length ? 'kept files differ from what the install wrote (edited by hand), and held ones belong to a skill folder with an edited file: delete them yourself if you no longer want them'
      : 'restart opencode; the package plugin provides the agents, skills and commands (opencode plugin add github:flashsprintsolutions/brief2app#main)';
    out({ base, global: values.global, dryRun: values['dry-run'], ...r, next });
    return;
  }
  const rt = RUNTIMES.opencode(process.env);
  const eff = await resolveConfig({ projectRoot: root, userConfigPath: values['user-org-config'] });
  const extensionDir = eff?.config?.extensions?.agentProfiles ? await fetchProfileDir(eff.config.extensions.agentProfiles, { projectRoot: root }) : undefined;
  const { profiles, errors } = discover({ projectRoot: root, extensionDir, includeUser: values.global });
  if (errors.length) throw new Error(`the profile catalog has errors: ${errors.join('; ')}`);
  const { models, tiers } = eff?.config?.agents ?? {};
  const { plan, present } = opencodeInstall.planInstall({
    pluginRoot: PLUGIN_ROOT, base, dataDir: rt.dataDir(), profiles, models, tiers, orgConfigPath: values['user-org-config'], selfImprove: values['self-improve'],
  });
  const deps = values['dry-run'] ? 'skipped (dry run)' : ensureDeps({ root: PLUGIN_ROOT, data: rt.dataDir(), also: dataDirs() });
  const result = opencodeInstall.applyPlan(plan, { base, dryRun: values['dry-run'], version: pluginVersion(), present, inputs: { orgConfigPath: values['user-org-config'] ?? null, selfImprove: values['self-improve'] ?? null } });
  out({ base, global: values.global, dryRun: values['dry-run'], dataDir: rt.dataDir(), deps, ...result,
    next: result.kept.length ? 'kept files differ from what a previous install wrote (edited by hand or not generated by brief2app); delete one to get the current version' : 'restart opencode, or wait for it to reload its config folder; check with: opencode debug agents --standalone' });
};

// ---- self-improvement

commands.improve = async ([action, ...rest]) => {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    'marketplace-source': { type: 'string' }, proposal: { type: 'string' }, diff: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' },
  } });
  const root = projectRoot();
  if (action === 'target') {
    const eff = await resolveConfig({ projectRoot: root });
    out(resolveTarget({ orgTarget: eff?.config?.selfImprove?.target, marketplaceSource: values['marketplace-source'] }));
    return;
  }
  if (action === 'precheck') {
    const diff = fs.readFileSync(values.diff, 'utf8');
    const eff = positionals[0] ? effectiveOf(runCtx(positionals[0]).dir) : null;
    const r = precheck({ diff, prTitle: values.title || '', prBody: values.body ? fs.readFileSync(values.body, 'utf8') : '', config: eff?.config });
    out(r);
    if (r.block) process.exitCode = 1;
    return;
  }
  const { dir } = runCtx(positionals[0]);
  const retroFile = artifactPath(dir, 'retro.json');
  const retro = assertValid('retro.schema.json', readJson(retroFile), 'retro.json');
  const eff = effectiveOf(dir);
  const mode = eff?.config?.selfImprove?.mode ?? 'on';
  if (action === 'save-local') {
    out({ saved: improve.saveLocal(retro), proposals: retro.proposals.length });
  } else if (action === 'prepare') {
    if (mode !== 'on') throw new Error(`selfImprove.mode is ${mode}; PRs are disabled`);
    const p = retro.proposals.find((x) => x.slug === values.proposal);
    if (!p) throw new UsageError(`--proposal must be one of: ${retro.proposals.map((x) => x.slug).join(', ')}`);
    if (p.scope === 'org') return prepareOrg(dir, retro, p, eff, root);
    const target = resolveTarget({ orgTarget: eff?.config?.selfImprove?.target, marketplaceSource: values['marketplace-source'] });
    if (!target.repo) throw new Error(target.warnings.join(' '));
    const creds = detectCredentials();
    const pf = preflight(target.repo, { creds });
    if (!pf.ok) {
      improve.saveLocal(retro);
      out({ savedLocally: true, error: pf.error, login: pf.loginHint });
      return;
    }
    writeJson(path.join(dir, 'improve.json'), { target: target.repo, fork: pf.push ? null : pf.fork });
    const prep = improve.prepare({ target: target.repo, proposal: p, creds });
    const changed = (prep.diff.match(/^[+-](?![+-])/gm) || []).length;
    if (changed > 300) throw new Error(`proposal ${p.slug} changes ${changed} lines; the limit is 300 per PR`);
    const body = improve.prBody(p, prep.checks);
    const pre = precheck({ diff: prep.diff, prTitle: p.title, prBody: body, config: eff?.config });
    const record = { slug: p.slug, target: target.repo, fork: pf.push ? null : pf.fork, branch: prep.branch, base: prep.base, workdir: prep.dir, title: p.title, body, checks: prep.checks, precheck: pre, changedLines: changed, diffSha256: improve.digest(prep.diff) };
    writeJson(artifactPath(dir, `improve-${p.slug}.json`), record);
    atomicWrite(artifactPath(dir, `improve-${p.slug}.diff`), prep.diff);
    out({ ...record, diffFile: artifactPath(dir, `improve-${p.slug}.diff`), warnings: target.warnings });
  } else if (action === 'open-pr') {
    if (mode !== 'on') throw new Error(`selfImprove.mode is ${mode}; PRs are disabled`);
    const recFile = artifactPath(dir, `improve-${values.proposal}.json`);
    const rec = readJson(recFile);
    const g5 = ap.explain(dir, 'G5');
    if (!g5.approved) throw new Error(`G5 developer review is not approved: ${g5.reason}`);
    const dropped = g5.record.data?.dropped || [];
    if (dropped.includes(rec.slug)) throw new Error(`proposal ${rec.slug} was dropped at G5`);
    if (rec.precheck.block) throw new Error('secrets detected in the proposed change; PR creation is blocked');
    // G5 binds to the exact prepared diff: its sha256 is recorded in the G5 decision data.
    const approvedSha = g5.record.data?.diffs?.[rec.slug];
    if (!approvedSha) throw new Error(`G5 approval does not name the reviewed diff of ${rec.slug}; record G5 with --data '{"diffs":{"${rec.slug}":"<diffSha256 from improve prepare>"}}'`);
    if (rec.kind === 'org-local') {
      // Local org config: written in place, only if it is still the file that was reviewed.
      const diff = fs.readFileSync(artifactPath(dir, `improve-${rec.slug}.diff`), 'utf8');
      if (improve.digest(diff) !== approvedSha) throw new Error('the change differs from what was approved at G5; re-run improve prepare and review again');
      if (improve.digest(fs.readFileSync(rec.file, 'utf8')) !== rec.beforeSha256) throw new Error(`${rec.file} changed since improve prepare; re-run prepare and review again`);
      const next = fs.readFileSync(artifactPath(dir, `improve-${rec.slug}.org.yaml`), 'utf8');
      if (findSecrets(next).length) throw new Error('secrets detected in the proposed org config; update is blocked');
      atomicWrite(rec.file, next);
      out({ updated: rec.file });
      return;
    }
    const current = improve.currentDiff(rec.workdir, rec.base, rec.commit);
    if (findSecrets(current).length) throw new Error('secrets detected in the working copy; PR creation is blocked');
    if (improve.digest(current) !== approvedSha) throw new Error('the change differs from what was approved at G5; re-run improve prepare and review again');
    const labels = rec.kind === 'org-pr' ? ['self-improvement', 'scope:org'] : undefined;
    const url = improve.openPr({ dir: rec.workdir, branch: rec.branch, target: rec.target, fork: rec.fork, title: rec.title, body: rec.body, creds: detectCredentials(), state: rec, save: (s) => writeJson(recFile, s), labels });
    out({ url, ...(rec.droppedLabels?.length ? { droppedLabels: rec.droppedLabels, warning: `the ${rec.droppedLabels.join(', ')} label(s) could not be applied; the brief2app label is on the PR` } : {}) });
  } else if (action === 'org-source') {
    // The top-level org config text, for the retro agent to write scope:org patches against.
    const t = improve.orgTarget(eff?.sources, root);
    if (t.kind === 'none') return out({ kind: 'none', reason: t.reason });
    const { text } = await loadRefText(t, { creds: detectCredentials() });
    const file = artifactPath(dir, 'org-config.current.yaml');
    atomicWrite(file, text);
    out({ kind: t.kind, ref: t.kind === 'local' ? t.path : t.raw, file });
  } else throw new UsageError('improve target|precheck|save-local|org-source|prepare|open-pr');
};

/** scope:org proposal: update the local org config file, or prepare a PR to the github: org config repo. */
function prepareOrg(dir, retro, p, eff, root) {
  const t = improve.orgTarget(eff?.sources, root);
  if (t.kind === 'none') {
    improve.saveLocal(retro);
    return out({ savedLocally: true, reason: t.reason });
  }
  let record;
  if (t.kind === 'local') {
    const before = fs.readFileSync(t.path, 'utf8');
    const { next, diff } = improve.applyOrgPatch(before, p.patch);
    atomicWrite(artifactPath(dir, `improve-${p.slug}.org.yaml`), next);
    record = { slug: p.slug, kind: 'org-local', file: t.path, beforeSha256: improve.digest(before), title: p.title, diff };
  } else {
    const repo = `${t.owner}/${t.repo}`;
    const creds = detectCredentials();
    const pf = preflight(repo, { creds });
    if (!pf.ok) {
      improve.saveLocal(retro);
      return out({ savedLocally: true, error: pf.error, login: pf.loginHint });
    }
    const prep = improve.prepareOrgPr({ target: t, proposal: p, creds });
    record = { slug: p.slug, kind: 'org-pr', target: repo, fork: pf.push ? null : pf.fork, branch: prep.branch, base: prep.base, workdir: prep.dir, title: p.title, body: improve.prBody(p, prep.checks), checks: prep.checks, diff: prep.diff };
  }
  const pre = precheck({ diff: record.diff, prTitle: p.title, prBody: record.body || p.rationale, config: eff?.config });
  const { diff, ...rest } = { ...record, precheck: pre, diffSha256: improve.digest(record.diff) };
  writeJson(artifactPath(dir, `improve-${p.slug}.json`), rest);
  atomicWrite(artifactPath(dir, `improve-${p.slug}.diff`), diff);
  out({ ...rest, diffFile: artifactPath(dir, `improve-${p.slug}.diff`) });
}

commands.gh = async ([action, repo]) => {
  if (action !== 'preflight') throw new UsageError('gh preflight <owner/repo>');
  out(preflight(repo));
};

// ---- CI

function gitDiff(base) {
  return execFileSync('git', ['diff', `${base}...HEAD`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

commands.ci = async ([action, ...rest]) => {
  const { values } = parseArgs({ args: rest, options: { base: { type: 'string', default: 'origin/main' }, pr: { type: 'string' } } });
  if (action === 'validate-profiles') {
    const errors = [];
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.md')) files.push(p); } };
    walk(path.join(PLUGIN_ROOT, 'agents'));
    const names = new Set();
    for (const f of files) {
      const r = checkProfile(fs.readFileSync(f, 'utf8'), path.relative(PLUGIN_ROOT, f));
      errors.push(...r.errors);
      if (r.profile) {
        if (names.has(r.profile.name)) errors.push(`duplicate role ${r.profile.name}`);
        names.add(r.profile.name);
        for (const io of [...r.profile.x.inputs, ...r.profile.x.outputs]) if (io.schema && !schemaNames().includes(io.schema)) errors.push(`${f}: unknown schema ${io.schema}`);
        errors.push(...tierErrors(r.profile, path.relative(PLUGIN_ROOT, f)));
      }
    }
    const total = files.reduce((a, f) => a + (checkProfile(fs.readFileSync(f, 'utf8'), f).profile?.frontmatter.description.length || 0), 0);
    if (total > 6000) errors.push(`combined agent descriptions are ${total} chars; keep under 6000`);
    out({ valid: !errors.length, profiles: files.length, errors });
    if (errors.length) process.exitCode = 1;
  } else if (action === 'validate-examples') {
    const errors = [];
    const tmpl = path.join(PLUGIN_ROOT, 'templates', 'org-config.example.yaml');
    try { validateLayer(parseYamlSafe(fs.readFileSync(tmpl, 'utf8'), tmpl), tmpl); } catch (e) { errors.push(e.message); }
    const dflt = path.join(PLUGIN_ROOT, 'defaults', 'org-config.default.yaml');
    try { validateLayer(parseYamlSafe(fs.readFileSync(dflt, 'utf8'), dflt), dflt); } catch (e) { errors.push(e.message); }
    const exDir = path.join(PLUGIN_ROOT, 'test', 'fixtures', 'valid');
    for (const f of fs.existsSync(exDir) ? fs.readdirSync(exDir) : []) {
      const schema = f.replace(/\..*$/, '') + '.schema.json';
      const r = validate(schema, readJson(path.join(exDir, f)));
      if (!r.valid) errors.push(`${f}: ${r.errors.join('; ')}`);
    }
    out({ valid: !errors.length, errors });
    if (errors.length) process.exitCode = 1;
  } else if (action === 'protected-paths') {
    const diff = gitDiff(values.base);
    const sensitive = diffPaths(diff).filter((p) => SENSITIVE_PATHS.some((re) => re.test(p)));
    out({ sensitive, note: sensitive.length ? 'Protected paths changed: a security CODEOWNER must approve.' : 'No protected paths changed.' });
    if (sensitive.length && process.env.B2A_SELF_IMPROVEMENT_PR === '1') {
      process.stderr.write('Self-improvement PRs may not change protected paths.\n');
      process.exitCode = 1;
    }
  } else if (action === 'secrets-scan') {
    const diff = gitDiff(values.base);
    const added = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n');
    const hits = findSecrets(added).filter((h) => !/REDACTED|EXAMPLE|example/.test(h.match));
    out({ secrets: hits.map((h) => ({ id: h.id })) });
    if (hits.length) process.exitCode = 1;
  } else if (action === 'pr-text') {
    // PR metadata only (title, description, comments). Text comes from env/file, never argv.
    if (!values.pr) throw new UsageError('ci pr-text --pr <file with {title, body, comments[]}>');
    const { title = '', body = '', comments = [] } = JSON.parse(fs.readFileSync(values.pr, 'utf8'));
    const errors = [];
    if (!/^(feat|fix|docs|refactor|test|chore|perf|ci|build|style|revert)(\([\w./-]+\))?!?: \S/.test(title)) errors.push(`PR title is not a Conventional Commit ("type(scope): summary"); the squash merge becomes the release-please commit: ${JSON.stringify(title)}`);
    const texts = [['title', title], ['description', body], ...comments.map((c, i) => [`comment ${i + 1}`, c])];
    for (const [where, text] of texts) {
      for (const h of findSecrets(text || '').filter((x) => !/REDACTED|EXAMPLE|example/.test(x.match))) errors.push(`possible secret (${h.id}) in PR ${where}`);
    }
    if (process.env.B2A_SELF_IMPROVEMENT_PR === '1') {
      for (const section of ['## Problem', '## How it was tested']) if (!body.includes(section)) errors.push(`self-improvement PR description is missing "${section}"`);
    }
    out({ valid: !errors.length, errors });
    if (errors.length) process.exitCode = 1;
  } else if (action === 'check-repository') {
    const r = checkForkRepository({ currentRepo: process.env.GITHUB_REPOSITORY });
    out(r);
    if (!r.ok) process.exitCode = 1;
  } else if (action === 'release-check') {
    const manifest = readManifest();
    const market = readJson(path.join(PLUGIN_ROOT, '.claude-plugin', 'marketplace.json'));
    const errors = [];
    for (const p of market.plugins) if ('version' in p) errors.push(`marketplace entry ${p.name} must not set version (plugin.json wins)`);
    if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(manifest.version)) errors.push(`plugin.json version ${manifest.version} is not semver`);
    out({ valid: !errors.length, version: manifest.version, errors });
    if (errors.length) process.exitCode = 1;
  } else throw new UsageError('ci validate-profiles|validate-examples|protected-paths|secrets-scan|check-repository|release-check|pr-text');
};

// ---- retro measured before it proposes (ADR-028)

/**
 * `retro inputs <runId>`: artifacts/retro-inputs.json from cost-report.json, the run's and the onboarding's
 * engine-report.json and earlier retros of the same org. `retro check <runId>`: stamps the measured data into
 * retro.json and refuses proposals whose cited metrics differ from the inputs (exit 1 with the reasons).
 */
commands.retro = async ([action, runId]) => {
  const usage = 'retro inputs <runId> | retro check <runId>';
  if (!['inputs', 'check'].includes(action)) throw new UsageError(usage);
  const { dir, state } = runCtx(runId);
  const inputsFile = artifactPath(dir, retroMetrics.INPUTS_FILE);
  if (action === 'inputs') {
    const org = effectiveOf(dir)?.config?.org ?? null;
    const onboarding = state.project ? pp.onboardingDir(projectRoot(), state.project) : null;
    const engineReports = retroMetrics.engineReportFiles(dir, onboarding);
    const previous = improve.recentRetros({ limit: 11 }).filter((r) => r.runId !== runId).slice(0, 10);
    const inputs = retroMetrics.buildInputs({ runId, org, costReport: readJsonIfExists(reportFile(dir)), engineReports, previous, lessons: lessons.retroInputs(projectRoot()) });
    writeJson(inputsFile, assertValid('retro-inputs.schema.json', inputs, retroMetrics.INPUTS_FILE));
    out({ file: inputsFile, metrics: inputs.metrics.length, lessons: inputs.lessons?.length ?? 0, engines: inputs.engines.map((e) => ({ id: e.id, status: e.status, added: e.added, confirmed: e.confirmed, contradicted: e.contradicted })),
      ...(inputs.enginesReason ? { enginesReason: inputs.enginesReason } : {}), draftProposals: inputs.draftProposals.map((p) => p.slug), missing: inputs.missing });
    return;
  }
  const inputs = readJsonIfExists(inputsFile);
  if (!inputs) throw new Error(`${retroMetrics.INPUTS_FILE} missing: run "retro inputs ${runId}" before the retro agent`);
  const retroFile = artifactPath(dir, 'retro.json');
  const { retro, errors, warnings } = retroMetrics.checkRetro(readJson(retroFile), inputs);
  const v = validate('retro.schema.json', retro);
  const all = [...errors, ...(v.valid ? [] : v.errors.map((e) => `retro.json: ${e}`))];
  if (!all.length) writeJson(retroFile, retro);
  out({ valid: !all.length, errors: all, warnings, proposals: retro.proposals.length, unmeasured: retro.proposals.filter((p) => p.unmeasured || !(p.metrics ?? []).length).map((p) => p.slug) });
  if (all.length) process.exitCode = 1;
};

// ---- code-graph engines (ADR-029, ADR-030): install, status, outdated and the per-engine report

commands.engines = async ([action, ...args]) => {
  const usage = 'engines install [--engine <id>] [--check] [--org-config <ref>] | engines status [--repo <path>] [--org-config <ref>] | engines outdated | '
    + 'engines report <runId> | engines report --project <name> | engines report --file <engine-report.json> [--ledger <ledger.jsonl>]';
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    repo: { type: 'string' }, 'org-config': { type: 'string' }, project: { type: 'string' }, file: { type: 'string' }, ledger: { type: 'string' },
    engine: { type: 'string' }, check: { type: 'boolean', default: false },
  } });
  const root = projectRoot();
  const enginesDir = engines.engineDataDir(sharedDataDir());
  if (action === 'install') {
    const pins = engineInstall.enginePins();
    if (values.engine && !pins[values.engine]) throw new UsageError(`--engine must be one of ${Object.keys(pins).join(', ')}`);
    const effective = await resolveConfig({ projectRoot: root, flag: values['org-config'] });
    const config = effective.config;
    // Without --engine: the engines the config does not turn off. With --engine: that one, whatever the config says.
    const keys = Object.keys(engines.ENGINE_KEYS).filter((k) => (values.engine ? engines.ENGINE_KEYS[k].includes(values.engine) : true));
    const chosen = values.engine ? [values.engine] : [...new Set(keys.filter((k) => engines.settingOf(config, k) !== 'off').map((k) => engines.engineIdOf(config, k)))];
    if (values.check) {
      const list = Object.values(pins).map((pin) => ({ ...engineInstall.checkInstall(enginesDir, pin), wanted: chosen.includes(pin.id) }));
      const ok = list.every((e) => !e.wanted || e.installed);
      out({ dataDir: enginesDir, ok, engines: list, ...(ok ? {} : { next: `brief2app engines install${values.engine ? ` --engine ${values.engine}` : ''}` }) });
      if (!ok) process.exitCode = 1;
      return;
    }
    const forced = values.engine ? Object.fromEntries(keys.map((k) => [k, values.engine])) : null;
    const r = await ensureEnginesFor(forced ? { ...config, engines: { ...(config.engines ?? {}), ...forced } } : config, 'engines install', { keys });
    out({ dataDir: enginesDir, engines: r.engines, warnings: r.warnings });
    return;
  }
  if (action === 'outdated') {
    const list = engineInstall.outdated(engineInstall.enginePins());
    out({ engines: list, outdated: list.filter((e) => e.status === 'outdated').map((e) => e.id),
      note: 'Versions change only by a pin bump in a plugin release: PINNED and PINNED_INSTALL in lib/infra/tools.mjs (sha256 or lockfile) in one PR (docs/ORG-SETUP.md section 10). unknown = the upstream check failed (offline or no gh); nothing was changed.' });
    return;
  }
  if (action === 'status') {
    const effective = await resolveConfig({ projectRoot: root, flag: values['org-config'] });
    const plan = enginePlan(effective.config);
    const repo = path.resolve(root, values.repo ?? '.');
    const pins = engineInstall.enginePins();
    const list = Object.keys(engines.ENGINE_KEYS).map((key) => {
      const { engine, entry } = engines.resolveEngine(plan, key, { repo });
      const have = pins[entry.id] ? engineInstall.installed(enginesDir, pins[entry.id]) : null;
      return { key: `engines.${key}`, setting: engines.settingOf(effective.config, key), id: entry.id, pinned: entry.version, status: engine ? 'ready' : entry.status,
        ...(entry.found ? { found: entry.found } : {}), ...(entry.reason ? { reason: entry.reason } : {}), installed: have ? have.dir : null, env: ENGINE_ENV[entry.id] ?? {} };
    });
    out({ repo, dataDir: plan.dir, engines: list, note: 'The engines are required and installed by brief2app at their pins into the data dir (engines install; onboarding, init-run --project, resume and impact analyze do it first). ready = the pinned version runs (the plugin copy first, then the repo node_modules/.bin, then PATH); off = turned off in the org config. The scripts stay the source of truth (docs/ORG-SETUP.md).' });
    return;
  }
  if (action !== 'report') throw new UsageError(usage);
  let file;
  let ledger = values.ledger ? path.resolve(root, values.ledger) : null;
  if (values.file) file = path.resolve(root, values.file);
  else if (values.project) file = path.join(pp.onboardingDir(root, pp.assertProjectName(values.project)), engines.REPORT_FILE);
  else if (positionals[0]) {
    const { dir } = runCtx(positionals[0]);
    file = artifactPath(dir, engines.REPORT_FILE);
    ledger ??= budget.ledgerPath(dir);
  } else throw new UsageError(usage);
  const report = readJsonIfExists(file);
  if (!report) throw new Error(`no engine report at ${file}: "onboard system-index" and "impact analyze" write it`);
  // Cost is joined again on every read: the agent that reads the merged output records its ledger entries later.
  engines.joinCost(report, engines.readLedger(ledger));
  writeJson(file, assertValid('engine-report.schema.json', report, engines.REPORT_FILE));
  out({ file, ...report });
};

commands.version = async () => out({ version: pluginVersion(), node: process.version });

commands.help = async () => {
  process.stdout.write(`brief2app ${pluginVersion()}
Usage: node bin/brief2app.mjs <command> [...]
  init-run --brief <file> [--org-config <ref>] [--headless] [--project <name> [--profile-dir <dir>] [--fetch]]   (--project: existing-project mode; needs an approved, current profile)
  onboard preflight [--project <name>]   (before onboarding: engines and companion plugins to install first)
  onboard init --project <name> --repos a,b [--profile-dir <dir>] [--restart|--refresh [--fetch]|--recheck]   (onboard an existing project; the same command resumes)
  onboard init --project <name> --all [--exclude a,b]   (every git repo side by side in the workspace)   onboard init --project <name> --add a,b | --add-new [--exclude a,b]   onboard add <project> <repo>...   (add repos later)
  onboard links|org-config <project>   (the repo links, and the proposal for the org config's projects.<name>.repos and links)
  onboard status|next|compliance|agents|gate|stale <project>   onboard check <project> [--step <step>]   onboard step <project> <step> <status>   onboard record-repo|smoke <project> <repo>
  onboard snapshot <project> [<repo>...] [--fetch|--remove]   onboard facts <project> [<repo>...] | --dir <repo folder>   onboard system-index <project>   (script-first onboarding: pinned snapshots, repo facts, dependency index)
  onboard approve <project> [--decision approve|approve_with_changes|reject] [--steps read-repos,system-map] [--comment ...]   onboard convention <project> <repo> <file> [--new]
  request-size <runId> bug|small|large|refactor [--reason ...]   impact check <runId>   impact diff <runId> --base <ref> --branch <ref> [--repo <dir>]   human-prs <runId>
  impact analyze [<runId>] [--base <ref> --head <ref>] [--seed <file>] [--profile-dir <dir>] [--out <file>] [--engine-report <file>]   (deterministic impact chain: diff, breaking spec diff, client methods, call sites, nx affected, related tests, flows)
  engines install [--engine <id>] [--check]   engines status [--repo <path>]   engines outdated   (code-graph engines: install the pinned versions into the plugin data dir, integrity-checked; what runs; newer upstream releases for a pin bump)
  engines report <runId> | --project <name> | --file <f>   (per-engine report of added, confirmed and contradicted items, time and cost)
  adr index|check <dir>   adr for-files --dir <dir> [--repo <name>] <file or glob>...   (MADR 4.0 ADRs with paths; which decisions govern these files)
  resume <runId> [--force-unlock]      next <runId>      status [runId]      finish <runId>
  step <runId> <step> <pending|running|done|failed|skipped> [--error msg]
  record-artifact <runId> <name> <relPath> [--depends-on a,b] [--schema x.schema.json]
  validate <schema> <file>
  gaps normalize|list <runId>          gaps apply <runId> --accept GAP-001,.. --reject GAP-002,..
  plan check|render <runId>            plan batches <runId> <phaseId>
  gate <runId> <G1..G5> [--phase P1] [--headless]   approve <runId> --gate G2 [--phase P1] [--decision ...] [--comment ...] [--sha256 <digest shown by gate>]
  budget status|raise <runId>   budget record <runId> --role R --model M --in N --out N [--phase P] [--task T] [--agent-id A] [--cache-read N] [--cache-write N] [--usd X]
  affected <runId> --repo <dir> [--base <ref>] [--head <ref>] [--pr <owner/repo#n>] [--out <file>]   (changed files, shared-code check, nx affected projects, jest/vitest related tests and the commands to run; --pr adds the head's CI check runs)
  retro inputs <runId>   retro check <runId>   (retro-inputs.json: metrics from cost-report.json and engine-report.json, engine entries with trends, draft engine proposals | stamp and check retro.json's cited metrics)
  cost report <runId>   (writes artifacts/cost-report.json: USD and tokens by role, phase, task and model, cache-read share, cost per merged PR, watcher wakes, agent runs per role)
  telemetry env <runId> [--phase P] [--task T] [--role R] [--shell]   (OTel export env for a spawned agent, tagged b2a.run/phase/task/role; {} when telemetry is off or unsupported; never prints the headers value)
  models <runId> [--role R [--phase P]]   (model per role from agents.models, agents.tiers and the profile; with --role also the spend left and the headless launch flags)
  parallelism <runId> --running N      (adaptive developer count from CPU and memory)
  review-scope <runId> --phase P1 --base <ref> --branch <ref> [--repo <dir>]   (changed files and UI flag for parallel-review; resets ux and compliance findings)
  compliance scf fetch [--run <runId>] [--release <r>]   (download the pinned Secure Controls Framework release into the plugin data dir; checks its sha256)
  compliance scf lookup <framework|control|SCF id> [--run <runId>] [--release <r>] [--all]   (SCF ids, titles and mapping references, unmodified and attributed; --run applies the org overlay)
  compliance applicability <runId>   (which frameworks apply, from the profile's facts and defaults/compliance/applicability.yaml; writes compliance-applicability.json)
  compliance check|scope|agents|evidence <runId>   (plan checks and excluded controls | re-evaluate compliance-scope.json from the profile | also write the compliance-<domain> agents | render compliance-evidence-<framework>.md from the results)
  compliance route <runId> --base <ref> --branch <ref> [--repo <dir>] [--phase <P> --task <id>]   (which compliance domain agents review a PR and which are skipped, by path, glob, import, keyword and scanner-only rules; with --phase/--task writes phase-<P>/compliance-route-<task>.json for G3)
  port <runId> <taskId> [--name api --name e2e] [--avoid 4200,4201] [--release]   (reserve dev/e2e server ports for a task, one per --name)
  watch-prs <runId> [--interval-sec 120] [--max-minutes 360]   (read-only PR poller: exits 0 when the digest gains a MERGE/ROUTE/RERUN/CLOSED/MERGED line or already has one at start (reason actionable-at-start), a new stall or idle, 8 on timeout)
  pr-digest <runId> [--json]           (one read-only poll of the open PRs (merged/closed tracker entries listed without a gh call): a verdict line per tracked PR, its items, NEXT_MERGE; writes artifacts/pr-digest.json)
  proof enable <runId>   (a run frozen before proof existed: record proof.required in its effective config, with its provenance; never turns anything off)   proof capture <runId> <owner/repo#n> --test "<command>" --worktree <head worktree> [--base <ref>] [--screenshots <dir>] [--title "<part>"] [--evidence-test <file> --into <path>] [--no-behaviour-change] [--setup "<ui setup>"] [--fault "<browser-side fault>"]   (runs the test on a temporary base worktree and on the head, records commit, exit, duration, output tail and new screenshots with sha256 in artifacts/proof/<owner>__<repo>__<n>/capture.json; proof publish renders the Before and after from it)   proof template --type ui,api,script,ci | proof install | proof publish <runId> <owner/repo#n> --report <md> --type ui,api,script,ci [--attach <file>]... [--repo <worktree>]   (a verification-report pull request artifact for the PR head: validated for the change type, scrubbed, published with gh pr-artifact, recorded in proof-records.json)   proof check <runId> [<owner/repo#n>] [--head <sha>]   (read-only: is there a report for the head? exit 4 missing or stale, 5 unavailable or unreadable)
  pr-threads <runId> <owner/repo#n>    (read-only GraphQL: every review thread of the PR, all pages; a thread is done only when resolved; prints {pr, checkedAt, complete, open, resolved, replyOrResolve, wait, unresolved: [{id, threadId, path, line, author, title, outdated, lastId, lastAuthor, lastText, action: reply_or_resolve|wait}], unanswered: <the reply_or_resolve ones>}, writes artifacts/pr-threads/<owner>__<repo>__<n>.json; exits 2 while any thread is unresolved or not every page was read)
  resolve-thread <runId> <owner/repo#n> <threadId|rootCommentId> --reason "<accepted: ...>"    (resolves one review thread of a tracked PR, or of an improve/* PR on the improvement target, after the reviewer accepted the change: refused when the thread is resolved or its last comment is ours; logged to logs/orchestrator.jsonl)
  sarif fetch <runId> --pr <owner/repo#n> [--workflow security-scan.yml]   (read-only gh: the b2a-sarif-* artifacts of the PR head's scan run)
  sarif map <runId> --task <id> --sarif <dir> [--phase <P>] [--base <ref> --head <ref>] [--repo <dir>]   (findings with controls, domain and SCF ids; hunks holding finding lines)
  agents-health <runId> [--stale-minutes 30] [--within-hours 6]   (flagged subagents only: idle, polling loops, open background shells, registered agents of unknown liveness)
  agents start <runId> <taskId> --agent-id <id> --role <r> [--lane --phase --worktree] | agents stop <runId> --agent-id <id> | agents list <runId>   (registry of running agents, agents-running.json)
  agents status [<runId>] [--global]   agents refresh [<runId>] [--dry-run] [--force] [--prune] [--global]   (generated agents, skills and commands against the plugin: up-to-date, stale, update-required (no plugin version), hand-edited, orphaned; refresh regenerates the stale and update-required ones, a .new beside a hand-edited one; ADR-034, ADR-036)
  agents write-developer <runId> --repo <repo> --description <text> --preamble-file <file> [--kind developer|migration] [--force]   (the <repo>-developer or <repo>-migration-developer of the continuous flow, with its provenance)
  lessons add <role> --lesson <rule> --evidence <url|finding:id|run:id> | lessons list [<role>] [--retired] | lessons show <role> | lessons remove <role> <id> | lessons ack <role>   (what developer agents learned from reviews, ADR-035; the only writer; ack is for a person who has read an edited file)
  setup status|org-config [--forget]|migrate [--dry-run]|rollback <backup>   (status and org-config show which org config is in effect and where it came from; the project's setup layout version against the plugin's migrations/; migrations run at session start, init-run and before an agent starts, with a backup under .brief2app/backups; ADR-036)
  runtimes sync [--dry-run]|status   (mirror agents, commands and skills added by hand to one CLI's folder (Claude Code or opencode) to the other's, converted; reports what it will not mirror and why)
  config show|validate [file]|init|migrate <file>
  profiles list|validate
  opencode install [--project <dir> | --global] [--user-org-config <ref>] [--self-improve off|local|on] [--dry-run]   (fallback to opencode's plugin manager: writes the opencode agents, skills, commands and plugin pointer as files; see the opencode guide in docs/)
  opencode uninstall [--project <dir> | --global] [--dry-run]   (removes what the install wrote that nobody edited; the package plugin replaces it)
  improve target|precheck|save-local|prepare|open-pr
  gh preflight <owner/repo>
  ci validate-profiles|validate-examples|protected-paths|secrets-scan|check-repository|release-check|pr-text --pr <json>
`);
};

async function main() {
  const [cmd = 'help', ...argv] = process.argv.slice(2);
  const fn = commands[cmd];
  if (!fn) throw new UsageError(`unknown command "${cmd}". Run: node bin/brief2app.mjs help`);
  await fn(argv);
}

main().catch((err) => {
  const prefix = err instanceof UsageError ? 'usage: ' : err instanceof ConfigError ? 'config error: ' : 'error: ';
  process.stderr.write(`${prefix}${err.message}\n`);
  if (process.env.B2A_DEBUG) process.stderr.write(`${err.stack}\n`);
  process.exitCode = err instanceof UsageError ? 64 : 1;
});

