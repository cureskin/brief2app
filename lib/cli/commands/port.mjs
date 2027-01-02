import { parseArgs } from 'node:util';
import * as ports from '../../core/delivery/ports.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, runCtx } from '../shared/run-context.mjs';
import { out } from '../shared/io.mjs';

export const meta = {
  name: 'port',
  usage: [
    'port <runId> <taskId> [--name api --name e2e] [--avoid 4200,4201] [--release]   (reserve dev/e2e server ports for a task, one per --name)',
  ],
};

export const run = async ([runId, taskId, ...rest]) => {
  const { dir } = runCtx(runId);
  const usage = 'port <runId> <taskId> [--name api --name e2e ...] [--avoid 4200,4201] [--release]';
  if (!taskId || taskId.startsWith('-')) throw new UsageError(usage);
  const { values } = parseArgs({ args: rest, options: { release: { type: 'boolean', default: false }, avoid: { type: 'string', default: '' }, name: { type: 'string', multiple: true } } });
  const file = artifactPath(dir, 'ports.json');
  if (values.release) {
    const r = await ports.releaseTask(file, taskId);
    out({ taskId, released: r.port, ...(Object.keys(r.ports).length ? { releasedPorts: r.ports } : {}) });
    return;
  }
  const avoid = values.avoid.split(',').map((p) => p.trim()).filter(Boolean).map(Number);
  if (avoid.some((p) => !Number.isInteger(p))) throw new UsageError('--avoid takes comma-separated port numbers');
  out(values.name?.length ? await ports.reservePorts(file, taskId, values.name, { avoid }) : await ports.reservePort(file, taskId, { avoid }));
};
