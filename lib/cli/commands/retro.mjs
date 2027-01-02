import { validate, assertValid } from '../../util/validate.mjs';
import { readJson, readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import * as improve from '../../core/improve/improve.mjs';
import * as pp from '../../core/project/project-profile.mjs';
import * as retroMetrics from '../../core/improve/retro-metrics.mjs';
import * as lessons from '../../core/delivery/lessons.mjs';
import { reportFile } from '../../core/cost/report.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out, projectRoot } from '../shared/io.mjs';

/**
 * `retro inputs <runId>`: artifacts/retro-inputs.json from cost-report.json, the run's and the onboarding's
 * engine-report.json and earlier retros of the same org. `retro check <runId>`: stamps the measured data into
 * retro.json and refuses proposals whose cited metrics differ from the inputs (exit 1 with the reasons).
 */
export const meta = {
  name: 'retro',
  usage: [
    'retro inputs <runId>',
    'retro check <runId>   (retro-inputs.json: metrics from cost-report.json and engine-report.json, engine entries with trends, draft engine proposals | stamp and check retro.json\'s cited metrics)',
  ],
};

export const run = async ([action, runId]) => {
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
