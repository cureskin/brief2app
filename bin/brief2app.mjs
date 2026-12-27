#!/usr/bin/env node
// brief2app CLI. Deterministic operations used by the skills (and by humans in headless mode).
// Every command prints JSON to stdout on success and a readable error to stderr (exit 1) on failure.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { PLUGIN_ROOT, pluginVersion } from '../lib/deps.mjs';
import { validate, assertValid, schemaNames } from '../lib/validate.mjs';
import { resolveConfig, parseYamlSafe, validateLayer, migrate, ConfigError, loadRefText } from '../lib/resolve-config.mjs';
import * as st from '../lib/state.mjs';
import * as ap from '../lib/approvals.mjs';
import * as budget from '../lib/budget.mjs';
import { discover, checkProfile, fetchProfileDir } from '../lib/profiles.mjs';
import { checkPlan, parallelBatches, forecast, renderPlan } from '../lib/plan.mjs';
import { normalize, applyDecisions, checkGapMusts } from '../lib/gaps.mjs';
import { readJson, readJsonIfExists, writeJson, atomicWrite, logEvent, sha256File } from '../lib/fsutil.mjs';
import { precheck, findSecrets, diffPaths, SENSITIVE_PATHS } from '../lib/redact.mjs';
import { resolveTarget, checkForkRepository, readManifest } from '../lib/improve-target.mjs';
import { detectCredentials, preflight } from '../lib/gh-auth.mjs';
import * as improve from '../lib/improve.mjs';
import * as parallelism from '../lib/parallelism.mjs';
import * as ports from '../lib/ports.mjs';
import * as prWatch from '../lib/pr-watch.mjs';
import * as agentHealth from '../lib/agent-health.mjs';
import { isUiFile } from '../lib/ui-files.mjs';
import * as compliance from '../lib/compliance.mjs';
import { writeRunBin } from '../lib/run-bin.mjs';
import * as registry from '../lib/agents-registry.mjs';

class UsageError extends Error {}

const out = (obj) => process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);
// B2A_PROJECT_DIR is set by the run's R/bin/b2a wrapper, so the CLI finds the run from any working directory.
const projectRoot = () => path.resolve(process.env.B2A_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd());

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
  const phases = full || ap.isApproved(dir, 'G2') ? phaseIds(dir) : [];
  return st.stepOrder(phases, { selfImprove: eff?.config?.selfImprove?.mode ?? 'on', compliance: complianceFrameworks(dir, eff).all.length > 0 });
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

function roleModels(eff, { profiles }) {
  const models = Object.fromEntries(Object.entries(profiles).map(([n, p]) => [n, p.frontmatter.model || 'sonnet']));
  return { ...models, ...(eff?.config?.agents?.models || {}) };
}

/** Session that identifies the caller, or undefined when it did not say (then ownership is not checked). */
const callerSession = (explicit) => explicit ?? process.env.B2A_SESSION;

/** G3 needs a phase; every other gate refuses one. */
function checkGatePhase(gate, phase) {
  if (gate === 'G3' && !phase) throw new UsageError('G3 needs --phase');
  if (gate !== 'G3' && phase) throw new UsageError(`--phase is only valid for G3, not ${gate}`);
}

// ---------------------------------------------------------------- commands

const commands = {};

commands['init-run'] = async (argv) => {
  const { values } = parseArgs({ args: argv, options: {
    brief: { type: 'string' }, 'org-config': { type: 'string' }, 'user-org-config': { type: 'string' }, 'user-self-improve': { type: 'string' },
    headless: { type: 'boolean', default: false }, title: { type: 'string' }, session: { type: 'string' },
  } });
  if (!values.brief) throw new UsageError('init-run --brief <file> is required');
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
  const { runId, dir } = st.withProjectLock(root, () => {
    assertNoActiveRun(); // recheck under the lock
    const run = st.createRun(root, { headless: values.headless, activate: false });
    try {
      writeJson(artifactPath(run.dir, 'brief.json'), brief);
      writeJson(path.join(run.dir, 'effective-config.json'), effective);
      st.recordArtifact(run.dir, 'brief', 'artifacts/brief.json');
      st.recordArtifact(run.dir, 'effective-config', 'effective-config.json');
      st.acquireLock(run.dir, { session: st.sessionId(values.session) });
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
  out({ runId, runDir: dir, bin: path.join(dir, 'bin', 'b2a'), conflicts: effective.conflicts, warnings: effective.warnings, next: st.nextStep(st.loadState(dir), order(dir)) });
};

commands.resume = async (argv) => {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { 'force-unlock': { type: 'boolean', default: false }, session: { type: 'string' } } });
  const root = projectRoot();
  const { runId, dir } = runCtx(positionals[0]);
  st.acquireLock(dir, { session: st.sessionId(values.session), forceUnlock: values['force-unlock'] });
  st.setActiveRun(root, runId);
  const bin = writeRunBin(dir, { projectRoot: root });
  const state = st.loadState(dir);
  const changed = st.changedArtifacts(dir, state);
  const reset = [];
  if (changed.length) {
    // An edited artifact invalidates its own step and everything downstream.
    const affected = new Set([...changed, ...st.downstreamOf(state, changed)]);
    const stepFor = { brief: 'intake', 'compliance-profile': 'compliance', 'compliance-plan': 'compliance', 'compliance-scope': 'compliance', 'gap-report': 'discovery', requirements: 'requirements', architecture: 'architecture', plan: 'plan' };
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
  out({ runId, bin, status: state.status, changedArtifacts: changed, resetSteps: reset, next: st.nextStep(st.loadState(dir), order(dir)) });
};

commands.next = async ([runId]) => {
  const { dir, state } = runCtx(runId);
  const steps = order(dir);
  const step = st.nextStep(state, steps);
  const g2 = ap.isApproved(dir, 'G2');
  out({ runId, status: state.status, blockedReason: state.blockedReason, step, g2Approved: g2, steps: steps.map((s) => ({ step: s, status: state.steps[s]?.status ?? 'pending' })) });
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
  if (status === 'running' && /^(build|demo):/.test(step)) {
    const s = st.loadState(dir);
    s.currentPhase = step.split(':')[1];
    st.saveState(dir, s);
  }
  const s = st.updateStep(dir, step, status, values.error ? { error: values.error } : {});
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
    out({ phase: phase.id, batches: parallelBatches(phase.tasks, eff?.config?.budgets?.maxParallelDevelopers ?? 4) });
  } else throw new UsageError('plan check|render|batches <runId>');
};

/** Render plan.md from the current plan.json (deterministic). Returns the forecast. */
function renderPlanFile(dir, catalog) {
  const eff = effectiveOf(dir);
  const plan = readJson(artifactPath(dir, 'plan.json'));
  const f = forecast(plan, roleModels(eff, catalog));
  const md = renderPlan({ plan, requirements: readJsonIfExists(artifactPath(dir, 'requirements.json')), architecture: readJsonIfExists(artifactPath(dir, 'architecture.json')), effective: eff, forecastResult: f, budgets: eff?.config?.budgets });
  atomicWrite(artifactPath(dir, 'plan.md'), md);
  return f;
}

// ---- gates

async function gateChecks(dir, gate, phase) {
  const errs = [];
  if (gate === 'G1') {
    const req = readJsonIfExists(artifactPath(dir, 'requirements.json'));
    const gap = readJsonIfExists(artifactPath(dir, 'gap-report.json'));
    if (!req) errs.push('requirements.json missing');
    else {
      const v = validate('requirements.schema.json', req);
      if (!v.valid) errs.push(...v.errors);
      if (gap) errs.push(...checkGapMusts(gap, req));
    }
    errs.push(...compliance.gateErrors(dir, 'G1', { config: effectiveOf(dir)?.config }));
  }
  if (gate === 'G2') {
    let catalog;
    const plan = readJsonIfExists(artifactPath(dir, 'plan.json'));
    if (!plan) errs.push('plan.json missing');
    else {
      catalog = await profileCatalog(effectiveOf(dir));
      errs.push(...checkPlan(plan, { requirements: readJsonIfExists(artifactPath(dir, 'requirements.json')), roles: Object.keys(catalog.profiles) }));
    }
    if (plan && !errs.length) renderPlanFile(dir, catalog); // plan.md always reflects the plan being approved
    const up = ap.explain(dir, 'G1');
    if (!up.approved) errs.push(`G1 not valid: ${up.reason}`);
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
    if (run.scope) Object.assign(result, { complianceExcluded: compliance.excludedList(run.scope), complianceInferred: run.scope.inferred });
  }
  if (!approved) {
    st.heartbeat(dir, { session: callerSession(values.session), requireSession: true }); // a stale or anonymous caller may not change gate state of a locked run
    const instructions = `Review ${artifact}${gate === 'G2' ? ' (and artifacts/plan.md)' : ''}, then run: node ${path.join(PLUGIN_ROOT, 'bin', 'brief2app.mjs')} approve ${runId} --gate ${gate}${values.phase ? ` --phase ${values.phase}` : ''} [--decision approve|approve_with_changes|reject] [--comment "..."]; then resume with /brief2app:build --resume ${runId}`;
    const pending = assertValid('pending-gate.schema.json', { runId, gate, artifact, sha256, ...(values.phase ? { phase: values.phase } : {}), createdAt: new Date().toISOString(), instructions });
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
    comment: { type: 'string' }, data: { type: 'string' }, sha256: { type: 'string' },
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
  if (!arch || fs.existsSync(file) || eff?.sources?.some((s) => s.layer.startsWith('org') || ['flag', 'env', 'userConfig', 'project-file', 'managed'].includes(s.layer))) return;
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
  writeJson(artifactPath(dir, `phase-${values.phase}/review-scope.json`), { phase: values.phase, base: values.base, branch: values.branch, uiChanged, uiFiles, changedFiles });
  // Each round starts clean: a UI round needs a fresh ux review, a non-UI round has no UX findings.
  const ux = artifactPath(dir, `phase-${values.phase}/review-findings-ux-reviewer.json`);
  if (uiChanged) fs.rmSync(ux, { force: true });
  else writeJson(ux, { phase: values.phase, reviewer: 'ux-reviewer', findings: [] });
  // Every compliance domain agent reviews each phase round: clear their phase files so stale findings never count.
  const complianceAgents = readJsonIfExists(artifactPath(dir, 'compliance-scope.json'))?.agents ?? [];
  for (const a of complianceAgents) fs.rmSync(artifactPath(dir, `phase-${values.phase}/review-findings-${a}.json`), { force: true });
  out({ phase: values.phase, uiChanged, uiFiles, changedFiles, uxFindings: uiChanged ? 'cleared: ux-reviewer writes them this round' : 'empty: no UI files changed', complianceAgents });
};

// ---- compliance

commands.compliance = async ([action, runId, ...rest]) => {
  const usage = 'compliance check|scope|agents|evidence <runId> | compliance route <runId> --base <ref> --branch <ref> [--repo <dir>]';
  if (!['check', 'scope', 'agents', 'evidence', 'route'].includes(action)) throw new UsageError(usage);
  const { dir } = runCtx(runId);
  const eff = effectiveOf(dir);
  const config = eff?.config;
  const run = compliance.loadRun(dir, { config });
  const profileFile = artifactPath(dir, 'compliance-profile.json');
  const planFile = artifactPath(dir, 'compliance-plan.json');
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
      scopeStale: compliance.scopeStale(dir, scope), blockOn: compliance.blockOn(config), requirements: plan.requirements.length, questions: plan.questions });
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
    const { values } = parseArgs({ args: rest, options: { base: { type: 'string' }, branch: { type: 'string' }, repo: { type: 'string' } } });
    if (!values.base || !values.branch || [values.base, values.branch].some((r) => r.startsWith('-'))) throw new UsageError(usage);
    const repo = path.resolve(values.repo || projectRoot());
    const git = (args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const changedFiles = git(['diff', '--name-only', '--no-renames', '-z', `${values.base}...${values.branch}`]).split('\0').filter(Boolean);
    const added = git(['diff', '--no-renames', '--unified=0', `${values.base}...${values.branch}`]).split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n');
    out({ ...compliance.route(scope, plan, changedFiles, added), changedFiles });
  }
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

// ---- agents health (continuous delivery flow): stall detection from transcripts, no LLM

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
  out(agentHealth.checkSession(healthOptions(dir, values, usage)));
};

// ---- running-agents registry (runtime-neutral): who runs which task, for the delivery manager and agents-health

commands.agents = async ([action, runId, ...rest]) => {
  const usage = 'agents start <runId> <taskId> --agent-id <id> --role <role> [--lane <l>] [--phase <p>] [--worktree <dir>] | agents stop <runId> --agent-id <id> | agents list <runId>';
  if (!['start', 'stop', 'list'].includes(action)) throw new UsageError(usage);
  const { dir } = runCtx(runId);
  const file = registry.registryFile(dir);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    'agent-id': { type: 'string' }, role: { type: 'string' }, lane: { type: 'string' }, phase: { type: 'string' }, worktree: { type: 'string' },
  } });
  if (action === 'list') {
    out(registry.readRegistry(file));
    return;
  }
  if (!values['agent-id']) throw new UsageError(usage);
  if (action === 'stop') {
    out({ agentId: values['agent-id'], stopped: await registry.stopAgent(file, values['agent-id']) });
    return;
  }
  const taskId = positionals[0];
  if (!taskId || !values.role || positionals.length > 1) throw new UsageError(usage);
  const entry = await registry.startAgent(file, { agentId: values['agent-id'], taskId, role: values.role, lane: values.lane, phase: values.phase, worktree: values.worktree });
  out({ agentId: values['agent-id'], ...entry });
};

// ---- PR watcher (continuous delivery flow): read-only gh polling, no LLM

commands['watch-prs'] = async ([runId, ...rest]) => {
  const { dir } = runCtx(runId);
  const usage = 'watch-prs <runId> [--interval-sec 120] [--max-minutes 360] [--max-failures 5] [--no-agents-health] [--stale-minutes 30]';
  const { values } = parseArgs({ args: rest, options: {
    'interval-sec': { type: 'string', default: String(prWatch.WATCH_DEFAULTS.intervalSec) },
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
  const health = values['no-agents-health'] ? null : () => agentHealth.checkSession(hOpts);
  const { code, result } = await prWatch.watch({ runDir: dir, intervalSec, maxMinutes, maxFailures, log, health });
  out(result);
  process.exitCode = code;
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
    // Manual/headless usage entry (e.g. from `claude -p --output-format json`).
    const { values } = parseArgs({ args: rest, options: { role: { type: 'string' }, model: { type: 'string' }, in: { type: 'string' }, out: { type: 'string' }, phase: { type: 'string' } } });
    out(budget.record(dir, { role: values.role, model: values.model, inputTokens: Number(values.in), outputTokens: Number(values.out), ...(values.phase ? { phase: values.phase } : {}) }));
  } else throw new UsageError('budget status|raise|record <runId>');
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
    out({ url });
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

commands.version = async () => out({ version: pluginVersion(), node: process.version });

commands.help = async () => {
  process.stdout.write(`brief2app ${pluginVersion()}
Usage: node bin/brief2app.mjs <command> [...]
  init-run --brief <file> [--org-config <ref>] [--headless]
  resume <runId> [--force-unlock]      next <runId>      status [runId]      finish <runId>
  step <runId> <step> <pending|running|done|failed|skipped> [--error msg]
  record-artifact <runId> <name> <relPath> [--depends-on a,b] [--schema x.schema.json]
  validate <schema> <file>
  gaps normalize|list <runId>          gaps apply <runId> --accept GAP-001,.. --reject GAP-002,..
  plan check|render <runId>            plan batches <runId> <phaseId>
  gate <runId> <G1..G5> [--phase P1] [--headless]   approve <runId> --gate G2 [--phase P1] [--decision ...] [--comment ...] [--sha256 <digest shown by gate>]
  budget status|raise|record <runId>
  parallelism <runId> --running N      (adaptive developer count from CPU and memory)
  review-scope <runId> --phase P1 --base <ref> --branch <ref> [--repo <dir>]   (changed files and UI flag for parallel-review; resets ux and compliance findings)
  compliance check|scope|agents|evidence <runId>   (plan checks and excluded controls | re-evaluate compliance-scope.json from the profile | also write the compliance-<domain> agents | render compliance-evidence-<framework>.md from the results)
  compliance route <runId> --base <ref> --branch <ref> [--repo <dir>]   (which compliance domain agents review a PR, by the plan's routing rule)
  port <runId> <taskId> [--name api --name e2e] [--avoid 4200,4201] [--release]   (reserve dev/e2e server ports for a task, one per --name)
  watch-prs <runId> [--interval-sec 120] [--max-minutes 360]   (read-only PR poller: exits 0 on an actionable change, a new stall or idle, 8 on timeout)
  agents-health <runId> [--stale-minutes 30] [--within-hours 6]   (flagged subagents only: idle, polling loops, open background shells, registered agents of unknown liveness)
  agents start <runId> <taskId> --agent-id <id> --role <r> [--lane --phase --worktree] | agents stop <runId> --agent-id <id> | agents list <runId>   (registry of running agents, agents-running.json)
  config show|validate [file]|init|migrate <file>
  profiles list|validate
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

