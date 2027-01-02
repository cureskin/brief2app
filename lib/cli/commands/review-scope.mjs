import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import { isUiFileIn, repoInfo } from '../../core/project/repo-roles.mjs';
import * as compliance from '../../core/compliance/compliance.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, impactDrift, repoNameOf, runCtx } from '../shared/run-context.mjs';
import { out, projectRoot } from '../shared/io.mjs';

export const meta = {
  name: 'review-scope',
  usage: [
    'review-scope <runId> --phase P1 --base <ref> --branch <ref> [--repo <dir>]   (changed files and UI flag for parallel-review; resets ux and compliance findings)',
  ],
};

export const run = async ([runId, ...rest]) => {
  const { dir } = runCtx(runId);
  const usage = 'review-scope <runId> --phase P1 --base <pre-phase base> --branch <phase branch> [--repo <dir>]';
  const { values } = parseArgs({ args: rest, options: { phase: { type: 'string' }, base: { type: 'string' }, branch: { type: 'string' }, repo: { type: 'string' } } });
  if (!values.phase || !values.base || !values.branch) throw new UsageError(usage);
  if (!/^[A-Za-z0-9_.-]+$/.test(values.phase) || values.phase.includes('..') || [values.base, values.branch].some((r) => r.startsWith('-'))) throw new UsageError(usage);
  const repo = path.resolve(values.repo || projectRoot());
  // --no-renames: a renamed UI file counts by its old path too; -z: unquoted, NUL-separated names (non-ASCII paths).
  const changedFiles = execFileSync('git', ['-C', repo, 'diff', '--name-only', '--no-renames', '-z', `${values.base}...${values.branch}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter(Boolean);
  // The repo's role in the project profile decides what counts as UI code; path rules only for an api, mixed or unprofiled repo.
  const info = repoInfo(dir, repoNameOf(dir, repo));
  const uiFiles = changedFiles.filter((f) => isUiFileIn(f, info));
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
