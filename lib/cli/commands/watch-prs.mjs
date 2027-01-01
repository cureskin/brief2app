import { parseArgs } from 'node:util';
import * as prWatch from '../../core/delivery/pr-watch.mjs';
import { runtime } from '../../hosts/index.mjs';
import { warningLines as sessionWarnings } from '../../core/setup/session-start.mjs';
import { HEALTH_OPTIONS, healthOptions, lessonLines, prWatchConfigOf } from '../shared/delivery.mjs';
import { UsageError } from '../shared/errors.mjs';
import { effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out, projectRoot } from '../shared/io.mjs';

export const meta = {
  name: 'watch-prs',
  usage: [
    'watch-prs <runId> [--interval-sec 120] [--max-minutes 360]   (read-only PR poller: exits 0 when the digest gains a MERGE/ROUTE/RERUN/CLOSED/MERGED line or already has one at start (reason actionable-at-start), a new stall or idle, 8 on timeout)',
  ],
};

export const run = async ([runId, ...rest]) => {
  const { dir, state } = runCtx(runId);
  const usage = 'watch-prs <runId> [--interval-sec 120] [--max-minutes 360] [--max-failures 5] [--no-agents-health] [--stale-minutes 30]';
  const config = prWatchConfigOf(dir);
  const { values } = parseArgs({ args: rest, options: {
    'interval-sec': { type: 'string', default: String(config.prWatch?.intervalSec ?? prWatch.WATCH_DEFAULTS.intervalSec) },
    'max-minutes': { type: 'string', default: String(prWatch.WATCH_DEFAULTS.maxMinutes) },
    'max-failures': { type: 'string', default: String(prWatch.WATCH_DEFAULTS.maxFailures) },
    'no-agents-health': { type: 'boolean', default: false },
    ...HEALTH_OPTIONS,
  } });
  const intervalSec = Number(values['interval-sec']);
  const maxMinutes = Number(values['max-minutes']);
  const maxFailures = Number(values['max-failures']);
  if (!(intervalSec > 0) || !(maxMinutes > 0) || !Number.isInteger(maxFailures) || maxFailures < 1) throw new UsageError(usage);
  const log = (msg) => process.stderr.write(`watch-prs: ${msg}\n`);
  const hOpts = healthOptions(dir, values, usage);
  const health = values['no-agents-health'] ? null : () => runtime().agentsHealth(hOpts);
  const warnings = [...await sessionWarnings({ root: projectRoot(), run: runId, config: effectiveOf(dir)?.config ?? null }), ...lessonLines(dir, state).lines];
  for (const w of warnings) log(w);
  const { code, result } = await prWatch.watch({ runDir: dir, intervalSec, maxMinutes, maxFailures, log, health, config, warnings });
  out(result);
  process.exitCode = code;
};
