import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { assertValid } from '../../util/validate.mjs';
import * as st from '../../core/run/state.mjs';
import * as budget from '../../core/budget/budget.mjs';
import { readJson, readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import * as pp from '../../core/project/project-profile.mjs';
import * as impact from '../../core/impact/impact.mjs';
import { analyzeImpact } from '../../core/impact/impact-analyze.mjs';
import * as engines from '../../infra/engines/index.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, effectiveOf, impactDrift, profileRepos, runCtx } from '../shared/run-context.mjs';
import { enginePlan, ensureEnginesFor, stopOnEngineFailure, writeEngineReport } from '../shared/engines.mjs';
import { onboardEffective } from '../shared/org-config.mjs';
import { out, projectRoot } from '../shared/io.mjs';

const gitChanged = (repo, base, branch) => execFileSync('git', ['-C', repo, 'diff', '--name-only', '--no-renames', '-z', `${base}...${branch}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0').filter(Boolean);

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

export const meta = {
  name: 'impact',
  usage: [
    'impact check <runId>',
    'impact diff <runId> --base <ref> --branch <ref> [--repo <dir>]',
    'impact analyze [<runId>] [--base <ref> --head <ref>] [--seed <file>] [--profile-dir <dir>] [--out <file>] [--engine-report <file>]   (deterministic impact chain: diff, breaking spec diff, client methods, call sites, nx affected, related tests, flows)',
  ],
};

export const run = async ([action, ...args]) => {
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
