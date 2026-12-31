// Migration 003 (ADR-037): a project that used `brief2app opencode install` has copies of the agents, skills and commands in
// `.opencode/` and a pointer plugin that loads this plugin's guards. When opencode's package plugin is what runs (its process,
// or `B2A_OPENCODE_PACKAGE=1`), it registers all of them itself, so the copies are removed: only the files the install
// manifest says nobody edited, after the engine's backup (the manifest is rewritten from what was really removed); an edited one stays with a WARN, and the package plugin then leaves
// that agent, skill or command to the file. `recheck`: a project that gets the package plugin later is migrated then, not
// recorded as done now. Deterministic and idempotent; nothing is read outside the project.
import { hosts } from '../lib/runtime/index.mjs';

function plan({ root, env }) {
  const steps = [];
  const warnings = [];
  const removals = [];
  for (const h of hosts(env)) {
    const r = h.copiedInstallRemoval?.(root);
    if (!r) continue;
    steps.push(...r.steps);
    removals.push(r);
    for (const key of r.kept) warnings.push(`${key} was edited by hand, so it stays and the package plugin leaves it to the file; delete it to use the package plugin's version`);
    for (const key of r.held) warnings.push(`${key} stays with the edited file of its skill folder, which still reads it`);
  }
  if (!steps.length) return { steps, warnings: [], removals: [] };
  const files = steps.filter((s) => s.op === 'remove' && s.reason.endsWith('provided by the package plugin')).length;
  return { steps, warnings, removals, detail: `the package plugin provides ${files} files of the opencode file-copy install, so they were removed` };
}

export default {
  id: 3,
  name: 'opencode-package-plugin',
  description: 'remove the unedited files of the opencode file-copy install once the package plugin provides them',
  recheck: true,
  check: (ctx) => {
    const p = plan(ctx);
    return { needed: p.steps.length > 0, reasons: p.steps.map((s) => s.reason) };
  },
  plan: (ctx) => plan(ctx),
  apply: (ctx, p) => {
    ctx.applySteps(p.steps.filter((s) => !s.placeholder));
    for (const r of p.removals) ctx.applySteps(r.finish());
    ctx.warnings.push(...p.warnings);
    for (const r of p.removals) r.cleanup();
  },
};
