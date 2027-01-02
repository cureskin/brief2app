import path from 'node:path';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { assertValid } from '../../util/validate.mjs';
import { writeJson } from '../../util/fsutil.mjs';
import * as prThreads from '../../core/delivery/pr-threads.mjs';
import * as proofPublish from '../../core/proof/proof-publish.mjs';
import * as proofCapture from '../../core/proof/proof-capture.mjs';
import { enableProof, proofConfig, proofConfigOfRun } from '../../core/proof/proof.mjs';
import { PROOF_TYPES, reportTemplate } from '../../core/proof/proof-report.mjs';
import { UsageError } from '../shared/errors.mjs';
import { effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out } from '../shared/io.mjs';

const parseTypes = (v, usage) => {
  const types = String(v ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  if (!types.length || types.some((t) => !PROOF_TYPES.includes(t))) throw new UsageError(`--type takes ${PROOF_TYPES.join(', ')} (comma separated); ${usage}`);
  return types;
};

export const meta = {
  name: 'proof',
  usage: [
    'proof enable <runId>   (a run frozen before proof existed: record proof.required in its effective config, with its provenance; never turns anything off)',
    'proof capture <runId> <owner/repo#n> --test "<command>" --worktree <head worktree> [--base <ref>] [--screenshots <dir>] [--title "<part>"] [--evidence-test <file> --into <path>] [--no-behaviour-change] [--setup "<ui setup>"] [--fault "<browser-side fault>"]   (a later capture with the same title on the same head replaces the earlier one; runs the test on a temporary base worktree and on the head, records commit, exit, duration, output tail and new screenshots with sha256 in artifacts/proof/<owner>__<repo>__<n>/capture.json; proof publish renders the Before and after from it)',
    'proof template --type ui,api,eval,script,ci | proof install | proof publish <runId> <owner/repo#n> --report <md> --type ui,api,eval,script,ci [--attach <file>]... [--repo <worktree>]   (a verification-report pull request artifact for the PR head: scrubbed, validated for the change type, published with gh pr-artifact, recorded in proof-records.json; problems never stop the upload, the report lists them under "Proof problems" and status is uploaded_with_problems; only secrets and personal data in an SVG are refused)',
    'proof check <runId> [<owner/repo#n>] [--head <sha>]   (read-only: is there a report for the head? exit 4 missing or stale, 5 unavailable or unreadable)',
  ],
};

export const run = async ([action, ...args]) => {
  const usage = 'proof template --type ui,api,eval,script,ci | proof install | proof enable <runId> | proof capture <runId> <owner/repo#n> --test "<command>" --worktree <head worktree> [--base <ref>] [--screenshots <dir>] [--title "<part title>"] [--evidence-test <file> --into <path>] [--no-behaviour-change] [--setup "<ui real-backend setup>"] [--fault "<browser-side fault>"] [--timeout-sec <n>] [--lines <n>] | proof publish <runId> <owner/repo#n> --report <md> --type ui,api,eval,script,ci [--attach <file>]... [<file>...] [--repo <worktree> [--base <ref>]] [--no-install] | proof check <runId> [<owner/repo#n>] [--head <sha>]';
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
  const cfg = proofConfigOfRun(dir);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    report: { type: 'string' }, type: { type: 'string' }, attach: { type: 'string', multiple: true }, repo: { type: 'string' }, base: { type: 'string' },
    head: { type: 'string' }, 'no-install': { type: 'boolean', default: false },
  } });
  const [key, ...more] = positionals;
  if (key && !prThreads.parsePrKey(key)) throw new UsageError(usage);
  if (action === 'check') {
    if (more.length) throw new UsageError(usage);
    if (values.head && !key) throw new UsageError(`--head needs a PR; ${usage}`);
    const results = key ? [await proofPublish.checkProof({ key, runDir: dir, cfg, head: values.head ?? null })] : await proofPublish.checkRun({ runDir: dir, cfg });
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
