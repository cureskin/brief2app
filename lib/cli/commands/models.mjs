import { parseArgs } from 'node:util';
import * as budget from '../../core/budget/budget.mjs';
import { runtime } from '../../hosts/index.mjs';
import { unsupported as unsupportedIn } from '../../hosts/neutral/adapter.mjs';
import { DEFAULT_TIERS, modelTable } from '../../core/budget/models.mjs';
import { effectiveOf, profileCatalog, runCtx } from '../shared/run-context.mjs';
import { out } from '../shared/io.mjs';

export const meta = {
  name: 'models',
  usage: [
    'models <runId> [--role R [--phase P]]   (model per role from agents.models, agents.tiers and the profile; with --role also the spend left and the headless launch flags)',
  ],
};

export const run = async ([runId, ...rest]) => {
  const { dir, state } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { role: { type: 'string' }, phase: { type: 'string' } } });
  const eff = effectiveOf(dir);
  const { profiles } = await profileCatalog(eff);
  const { models = {}, tiers = {} } = eff?.config?.agents || {};
  const rt = runtime();
  const rows = modelTable({ profiles, models, tiers, modelFor: rt.modelFor });
  if (!values.role) {
    out({ runtime: rt.id, tiers: { ...DEFAULT_TIERS, ...tiers }, models: rows });
    return;
  }
  const row = rows.find((r) => r.role === values.role) ?? rt.modelFor(values.role, { profiles, models, tiers, detail: true });
  const maxBudgetUsd = budget.remaining(dir, { budgets: eff?.config?.budgets, overrides: state.budgetOverrides, phase: values.phase ?? state.currentPhase });
  const args = rt.headlessArgs({ model: row.model, maxBudgetUsd: maxBudgetUsd ?? undefined });
  out({ runtime: rt.id, ...row, maxBudgetUsd, headlessArgs: args ?? unsupportedIn(rt.id, 'headlessLaunch', 'headless launch flags') });
};
