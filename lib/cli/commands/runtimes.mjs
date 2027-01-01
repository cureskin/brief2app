import { parseArgs } from 'node:util';
import * as agentSync from '../../core/profiles/agent-sync.mjs';
import * as runtimesSync from '../../core/setup/runtimes-sync.mjs';
import { UsageError } from '../shared/errors.mjs';
import { out, projectRoot } from '../shared/io.mjs';

export const run = async ([action, ...rest]) => {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { 'dry-run': { type: 'boolean', default: false } } });
  if (!['sync', 'status'].includes(action) || positionals.length || (action === 'status' && values['dry-run'])) throw new UsageError('runtimes sync [--dry-run] | runtimes status');
  const root = projectRoot();
  const config = await agentSync.loadConfig({ root });
  const r = runtimesSync.sync({ root, dryRun: action === 'status' || values['dry-run'], models: config?.agents?.models, tiers: config?.agents?.tiers });
  out({ ...r, summary: runtimesSync.summary(r) });
};
