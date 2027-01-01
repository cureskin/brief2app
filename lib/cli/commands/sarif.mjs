import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { assertValid } from '../../util/validate.mjs';
import { loadRefText, parseRef } from '../../core/config/resolve.mjs';
import { readJsonIfExists, writeJson, atomicWrite } from '../../util/fsutil.mjs';
import * as compliance from '../../core/compliance/compliance.mjs';
import * as sarif from '../../core/compliance/sarif-map.mjs';
import { runtime } from '../../hosts/index.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out, projectRoot } from '../shared/io.mjs';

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

export const meta = {
  name: 'sarif',
  usage: [
    'sarif fetch <runId> --pr <owner/repo#n> [--workflow security-scan.yml]   (read-only gh: the b2a-sarif-* artifacts of the PR head\'s scan run)',
    'sarif map <runId> --task <id> --sarif <dir> [--phase <P>] [--base <ref> --head <ref>] [--repo <dir>]   (findings with controls, domain and SCF ids; hunks holding finding lines)',
  ],
};

export const run = async ([action, runId, ...rest]) => {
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
