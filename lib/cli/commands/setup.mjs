import path from 'node:path';
import { parseArgs } from 'node:util';
import { packageInfo, pluginVersion } from '../../core/setup/deps.mjs';
import { ORG_LAYERS, findOrgSource } from '../../core/config/resolve.mjs';
import * as orgMemory from '../../core/config/org-memory.mjs';
import * as st from '../../core/run/state.mjs';
import { hosts } from '../../hosts/index.mjs';
import * as agentSync from '../../core/profiles/agent-sync.mjs';
import * as setup from '../../core/setup/setup-migrate.mjs';
import { UsageError } from '../shared/errors.mjs';
import { effectiveOf } from '../shared/run-context.mjs';
import { out, projectRoot } from '../shared/io.mjs';

const SETUP_USAGE = 'setup status [--user-org-config <ref>] | setup org-config [--forget] | setup migrate [--dry-run] | setup rollback <backup>';

/**
 * Which org config a new run would use in this workspace and where it comes from, the one remembered from an earlier --org-config, and
 * which config the status values come from (an active run keeps its own).
 */
function orgConfigInEffect(root, { userConfigPath }) {
  const warnings = [];
  const source = findOrgSource({ userConfigPath, projectRoot: root, warnings });
  const remembered = orgMemory.recall(root);
  const runId = st.getActiveRun(root);
  const own = runId ? effectiveOf(st.runDir(root, runId)) : null;
  return {
    statusConfig: own?.config
      ? { from: 'activeRun', runId, sources: own.sources.filter((x) => x.layer !== 'defaults').map((x) => ({ layer: x.layer, ref: x.ref })), note: 'setup values (such as autoMigrate) come from the active run, which keeps the org config it started with; inEffect is what a new run would use' }
      : { from: 'workspace' },
    inEffect: source ? { layer: source.layer, ref: source.ref } : null,
    remembered: remembered ? { ...remembered, exists: orgMemory.present(remembered), file: path.join(root, orgMemory.MEMORY_FILE) } : null,
    precedence: [...ORG_LAYERS, 'managed'],
    warnings,
  };
}

export const meta = {
  name: 'setup',
  usage: [
    'setup status|org-config [--forget]|migrate [--dry-run]|rollback <backup>   (status and org-config show which org config is in effect and where it came from; the project\'s setup layout version against the plugin\'s migrations/; migrations run at session start, init-run and before an agent starts, with a backup under .brief2app/backups; ADR-036)',
  ],
};

export const run = async ([action, ...rest]) => {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { 'dry-run': { type: 'boolean', default: false }, 'user-org-config': { type: 'string' }, forget: { type: 'boolean', default: false } } });
  const root = projectRoot();
  if (action === 'org-config' && !positionals.length && !values['dry-run']) {
    const forgot = values.forget ? orgMemory.forget(root) : undefined;
    out({ ...orgConfigInEffect(root, { userConfigPath: values['user-org-config'] }), ...(forgot === undefined ? {} : { forgot }) });
    return;
  }
  const config = await agentSync.loadConfig({ root, userConfigPath: values['user-org-config'] });
  if (action === 'status' && !positionals.length) {
    out({ ...await setup.status({ root, config }), plugin: pluginVersion(), package: { ...packageInfo(), active: hosts().some((h) => h.packageActive()) }, opencodeInstalls: hosts().map((h) => h.installStatus?.(root)).filter(Boolean), autoMigrate: setup.autoMigrate(config), orgConfig: orgConfigInEffect(root, { userConfigPath: values['user-org-config'] }), running: setup.runningAgents(root), backups: setup.backups(root) });
  } else if (action === 'migrate' && !positionals.length) {
    const r = await setup.migrate({ root, config, dryRun: values['dry-run'] });
    out({ ...r, summary: setup.summary(r) });
    if (r.status === 'failed') process.exitCode = 1;
  } else if (action === 'rollback' && positionals.length === 1 && !values['dry-run']) {
    out(setup.rollback({ root, ts: positionals[0] }));
  } else throw new UsageError(SETUP_USAGE);
};
