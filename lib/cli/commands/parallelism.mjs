import { parseArgs } from 'node:util';
import { readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import * as parallelism from '../../core/plan/parallelism.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out, projectRoot } from '../shared/io.mjs';

export const meta = {
  name: 'parallelism',
  usage: [
    'parallelism <runId> --running N      (adaptive developer count from CPU and memory)',
  ],
};

export const run = async ([runId, ...rest]) => {
  const { dir } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { running: { type: 'string' }, 'sample-ms': { type: 'string', default: '1000' } } });
  const running = Number(values.running);
  if (!Number.isInteger(running) || running < 0) throw new UsageError('parallelism <runId> --running <number of developers running now>');
  const cfg = parallelism.settings(effectiveOf(dir)?.config?.budgets);
  const file = artifactPath(dir, 'parallelism.json');
  const prev = readJsonIfExists(file);
  const load = await parallelism.sample(Number(values['sample-ms']));
  const d = parallelism.decide({ ...load, running, highSince: prev?.highSince ? Date.parse(prev.highSince) : null, cfg });
  const disk = parallelism.disk(projectRoot());
  const result = { ...load, running, ...d, highSince: d.highSince ? new Date(d.highSince).toISOString() : null, disk, warnings: disk.warning ? [disk.warning] : [], settings: cfg, checkedAt: new Date().toISOString() };
  writeJson(file, result);
  out(result);
};
