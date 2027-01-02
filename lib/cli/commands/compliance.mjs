import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { validate } from '../../util/validate.mjs';
import { readJsonIfExists, writeJson, atomicWrite } from '../../util/fsutil.mjs';
import * as compliance from '../../core/compliance/compliance.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out, projectRoot } from '../shared/io.mjs';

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

export const meta = {
  name: 'compliance',
  usage: [
    'compliance scf fetch [--run <runId>] [--release <r>]   (download the pinned Secure Controls Framework release into the plugin data dir; checks its sha256)',
    'compliance scf lookup <framework|control|SCF id> [--run <runId>] [--release <r>] [--all]   (SCF ids, titles and mapping references, unmodified and attributed; --run applies the org overlay)',
    'compliance applicability <runId>   (which frameworks apply, from the profile\'s facts and defaults/compliance/applicability.yaml; writes compliance-applicability.json)',
    'compliance check|scope|agents|evidence <runId>   (plan checks and excluded controls | re-evaluate compliance-scope.json from the profile | also write the compliance-<domain> agents | render compliance-evidence-<framework>.md from the results)',
    'compliance route <runId> --base <ref> --branch <ref> [--repo <dir>] [--phase <P> --task <id>]   (which compliance domain agents review a PR and which are skipped, by path, glob, import, keyword and scanner-only rules; with --phase/--task writes phase-<P>/compliance-route-<task>.json for G3)',
  ],
};

export const run = async ([action, runId, ...rest]) => {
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
