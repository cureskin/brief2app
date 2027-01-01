// What both runtimes do at a session start, at init-run and at resume, in this order (ADR-036): the pending setup
// migrations (lib/core/setup/setup-migrate.mjs), then the refresh of generated agents, skills and commands (lib/core/profiles/agent-sync.mjs, ADR-034),
// then the mirror of files added by hand to one CLI's folder (lib/core/setup/runtimes-sync.mjs), then a warning once when an `--all` project has repos in the workspace that are not onboarded. A failed, held or deferred
// migration skips the later steps: they would work on a layout that is not the one the plugin expects. Never throws.
import * as agentSync from '../profiles/agent-sync.mjs';
import * as mirror from './runtimes-sync.mjs';
import * as setup from './setup-migrate.mjs';
import { newRepoWarnings } from '../project/workspace.mjs';

/** The lines a caller prints, and whether it must refuse to start a task: `{ warnings, blocked }` (a message or null). `opts.gate` is a result of `setup.gate` already taken. */
export async function sessionStart(opts) {
  const { root, env = process.env } = opts.ctx ?? opts;
  const config = (opts.ctx ?? opts).config ?? null;
  const warnings = [];
  try {
    const gate = opts.gate ?? await setup.gate({ root, env, config });
    warnings.push(...gate.lines);
    if (gate.why) warnings.push(`WARN setup: new tasks are blocked: ${gate.why}`);
    if (['failed', 'held', 'manual', 'deferred'].includes(gate.result.status)) return { warnings, blocked: gate.why };
  } catch (err) {
    warnings.push(`setup: could not check the setup version: ${err.message}`);
    return { warnings, blocked: null };
  }
  const agents = agentSync.sessionStart({ ...opts, adopt: !setup.readSetup(root).hold });
  warnings.push(...agents.warnings);
  warnings.push(...mirror.sessionStart({ root, env, write: config?.agents?.autoRefresh !== false, models: config?.agents?.models, tiers: config?.agents?.tiers }).warnings);
  warnings.push(...newRepoWarnings(root, { surface: opts.surface ?? 'session-start' }));
  return { warnings, blocked: null };
}

/** The digest and watch-prs warnings: setup, agents and the mirror's conflicts. */
export async function warningLines(opts) {
  const { root, config = null, env = process.env } = opts;
  return [...await setup.warningLines({ root, env, config }), ...agentSync.warningLines(opts), ...mirror.warningLines({ root, env, models: config?.agents?.models, tiers: config?.agents?.tiers }), ...newRepoWarnings(root, { surface: 'pr-digest' })];
}
