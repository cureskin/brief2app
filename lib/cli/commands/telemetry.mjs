import { parseArgs } from 'node:util';
import { runtime } from '../../hosts/index.mjs';
import { telemetryEnvFor } from '../../core/cost/index.mjs';
import { headersEnvName, shellLines } from '../../core/cost/otlp.mjs';
import { UsageError } from '../shared/errors.mjs';
import { effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out } from '../shared/io.mjs';

export const meta = {
  name: 'telemetry',
  usage: [
    'telemetry env <runId> [--phase P] [--task T] [--role R] [--shell]   (OTel export env for a spawned agent, tagged b2a.run/phase/task/role; {} when telemetry is off or unsupported; never prints the headers value)',
  ],
};

export const run = async ([action, runId, ...rest]) => {
  if (action !== 'env') throw new UsageError('telemetry env <runId> [--phase P] [--task T] [--role R] [--shell]');
  const { dir } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { phase: { type: 'string' }, task: { type: 'string' }, role: { type: 'string' }, shell: { type: 'boolean', default: false } } });
  const telemetry = effectiveOf(dir)?.config?.telemetry ?? {};
  const { env, supported, reason } = telemetryEnvFor({ rt: runtime(), telemetry, tags: { run: runId, phase: values.phase, task: values.task, role: values.role } });
  if (!supported) process.stderr.write(`brief2app: telemetry env: unsupported: ${reason}\n`);
  // The headers value is never printed: --shell refers to the named variable, JSON leaves it out.
  const headersEnv = Object.keys(env).length ? headersEnvName(telemetry) : null;
  if (headersEnv && !process.env[headersEnv]) process.stderr.write(`brief2app: telemetry env: ${headersEnv} is not set, so the export sends no headers\n`);
  if (values.shell) {
    const lines = shellLines(env, { headersEnv });
    if (lines.length) process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }
  if (headersEnv) process.stderr.write(`brief2app: telemetry env: set OTEL_EXPORTER_OTLP_HEADERS from $${headersEnv} at launch (not printed)\n`);
  out(env);
};
