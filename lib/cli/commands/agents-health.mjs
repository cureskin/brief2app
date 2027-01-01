import { parseArgs } from 'node:util';
import { runtime } from '../../hosts/index.mjs';
import { HEALTH_OPTIONS, healthOptions } from '../shared/delivery.mjs';
import { out } from '../shared/io.mjs';
import { runCtx } from '../shared/run-context.mjs';

export const meta = {
  name: 'agents-health',
  usage: [
    'agents-health <runId> [--stale-minutes 30] [--within-hours 6]   (flagged subagents only: idle, polling loops, open background shells, registered agents of unknown liveness)',
  ],
};

export const run = async ([runId, ...rest]) => {
  const { dir } = runCtx(runId);
  const usage = 'agents-health <runId> [--stale-minutes 30] [--within-hours 6] [--session <id>] [--transcripts <dir>]';
  const { values } = parseArgs({ args: rest, options: HEALTH_OPTIONS });
  out(runtime().agentsHealth(healthOptions(dir, values, usage)));
};
