import path from 'node:path';
import { parseArgs } from 'node:util';
import { readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import * as pp from '../../core/project/project-profile.mjs';
import { affected as affectedSet, ciEvidence } from '../../core/impact/affected.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, runCtx } from '../shared/run-context.mjs';
import { out, projectRoot } from '../shared/io.mjs';

/**
 * `affected <runId> --repo <dir> [--base <ref>] [--head <ref>] [--pr <owner/repo#n>] [--out <file>]`: the changed
 * files, shared-code check, Nx affected projects, related tests and the commands to run (argument arrays, no
 * shell). In existing-project mode the repo map of the run's profile names the default branch and shared code.
 * --pr adds that PR's CI check runs on its head from the watcher's snapshot, the evidence QA cites for full suites.
 */
export const meta = {
  name: 'affected',
  usage: [
    'affected <runId> --repo <dir> [--base <ref>] [--head <ref>] [--pr <owner/repo#n>] [--out <file>]   (changed files, shared-code check, nx affected projects, jest/vitest related tests and the commands to run; --pr adds the head\'s CI check runs)',
  ],
};

export const run = async ([runId, ...args]) => {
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
