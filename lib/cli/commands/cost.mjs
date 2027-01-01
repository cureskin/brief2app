import { assertValid } from '../../util/validate.mjs';
import * as budget from '../../core/budget/budget.mjs';
import { writeJson } from '../../util/fsutil.mjs';
import { runtime } from '../../hosts/index.mjs';
import { selectSources } from '../../core/cost/index.mjs';
import { buildReport, reportFile } from '../../core/cost/report.mjs';
import { UsageError } from '../shared/errors.mjs';
import { effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out } from '../shared/io.mjs';

export const meta = {
  name: 'cost',
  usage: [
    'cost report <runId>   (writes artifacts/cost-report.json: USD and tokens by role, phase, task and model, cache-read share, cost per merged PR, watcher wakes, agent runs per role)',
  ],
};

export const run = async ([action, runId]) => {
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
