import { assertValid } from '../../util/validate.mjs';
import * as st from '../../core/run/state.mjs';
import { checkPlan, parallelBatches } from '../../core/plan/plan.mjs';
import { readJson, readJsonIfExists } from '../../util/fsutil.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, effectiveOf, profileCatalog, renderPlanFile, runCtx } from '../shared/run-context.mjs';
import { out } from '../shared/io.mjs';

export const meta = {
  name: 'plan',
  usage: [
    'plan check|render <runId>',
    'plan batches <runId> <phaseId>',
  ],
};

export const run = async ([action, runId, ...rest]) => {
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
    out({ phase: phase.id, batches: parallelBatches(phase.tasks, eff?.config?.budgets?.maxParallelDevelopers ?? 4), roles: Object.fromEntries(phase.tasks.map((t) => [t.id, t.ownerRole])) });
  } else throw new UsageError('plan check|render|batches <runId>');
};
