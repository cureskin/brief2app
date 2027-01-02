import { assertValid } from '../../util/validate.mjs';
import { readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import * as engines from '../../infra/engines/index.mjs';
import { dataDirs, sharedDataDir } from '../../hosts/index.mjs';

/**
 * Engine plan of a command (ADR-029, ADR-030): the config's engines keys; the plugin-installed engines and their
 * indexes are in the plugin data dir, never a repo. Required: an engine that is not off must run.
 */
export const enginePlan = (config) => engines.planEngines({ config, dataDir: sharedDataDir(), required: true });

/** Engines folders of every other plugin data dir (the other CLI's, an older install): a pinned copy there is adopted, not downloaded again (ADR-038). */
export const engineSearchDirs = () => dataDirs().map(engines.engineDataDir);

/**
 * Install the engines a step uses (no-op when the pinned versions are present; a changed pin is installed and the
 * old one pruned). Throws EngineRequiredError naming the engine, the step and the fix when a required one cannot be
 * installed. Returns the `engineInstall` part of the command's output.
 */
export async function ensureEnginesFor(config, step, { keys, required } = {}) {
  const r = await engines.ensureEngines({ config, dataDir: sharedDataDir(), searchDirs: engineSearchDirs(), step, ...(keys ? { keys } : {}), ...(required ? { required } : {}) });
  return { engines: r.engines.map(({ id, version, status, via, pruned, adoptedFrom }) => ({ id, version, status, ...(via ? { via } : {}), ...(pruned?.length ? { pruned } : {}), ...(adoptedFrom ? { adoptedFrom } : {}) })), warnings: r.warnings };
}

/** Stop a step whose required engine did not run: write the engine report first (the measurement), then throw. */
export function stopOnEngineFailure(plan, step, report) {
  const failed = engines.requiredFailures(plan);
  if (!failed.length) return;
  if (report) writeEngineReport(...report);
  throw engines.requiredError(failed, step);
}

/** Merge a command's engine sections into a scope's engine-report.json, join the cost ledger, validate and write it. */
export function writeEngineReport(file, scope, plan, ledgerFile) {
  if (!file || !plan.updates.length) return null;
  const report = engines.joinCost(engines.mergeReport(readJsonIfExists(file), { scope, updates: plan.updates }), engines.readLedger(ledgerFile));
  writeJson(file, assertValid('engine-report.schema.json', report, engines.REPORT_FILE));
  return file;
}
