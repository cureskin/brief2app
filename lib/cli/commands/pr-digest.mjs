import { parseArgs } from 'node:util';
import * as prWatch from '../../core/delivery/pr-watch.mjs';
import * as prDigest from '../../core/delivery/pr-digest.mjs';
import { warningLines as sessionWarnings } from '../../core/setup/session-start.mjs';
import { effectiveOf, runCtx } from '../shared/run-context.mjs';
import { lessonLines, prWatchConfigOf } from '../shared/delivery.mjs';
import { out, projectRoot } from '../shared/io.mjs';

export const meta = {
  name: 'pr-digest',
  usage: [
    'pr-digest <runId> [--json]           (one read-only poll of the open PRs (merged/closed tracker entries listed without a gh call): a verdict line per tracked PR, its items, NEXT_MERGE; writes artifacts/pr-digest.json)',
  ],
};

export const run = async ([runId, ...rest]) => {
  const { dir, state } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { json: { type: 'boolean', default: false } } });
  const lesson = lessonLines(dir, state);
  const warnings = [...await sessionWarnings({ root: projectRoot(), run: runId, config: effectiveOf(dir)?.config ?? null }), ...lesson.lines];
  const poll = await prWatch.pollOnce({ runDir: dir, config: prWatchConfigOf(dir), warnings });
  const digest = poll.digest ?? { generatedAt: new Date().toISOString(), prs: [], nextMerge: [], ...(warnings.length ? { warnings } : {}) };
  if (values.json) out(digest);
  else process.stdout.write(`${prDigest.digestLines(digest).join('\n')}\n`);
  lesson.markSeen();
};
