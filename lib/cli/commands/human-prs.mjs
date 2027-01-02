import { readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import * as pp from '../../core/project/project-profile.mjs';
import * as impact from '../../core/impact/impact.mjs';
import { artifactPath, impactOf, profileRepos, runCtx } from '../shared/run-context.mjs';
import { out } from '../shared/io.mjs';

export const meta = {
  name: 'human-prs',
  usage: [
    'human-prs <runId>',
  ],
};

export const run = async ([runId]) => {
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
