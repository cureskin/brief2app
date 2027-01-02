import path from 'node:path';
import { parseArgs } from 'node:util';
import { readJsonIfExists } from '../../util/fsutil.mjs';
import { resolveTarget } from '../../core/improve/improve-target.mjs';
import * as prThreads from '../../core/delivery/pr-threads.mjs';
import { UsageError } from '../shared/errors.mjs';
import { effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out } from '../shared/io.mjs';
import { runSelfLogin } from '../shared/delivery.mjs';

/** Lowercase owner/repo of the improvement target and fork: improve.json, else the selfImprove target of the run's config. */
function improveReposOf(dir) {
  const repos = new Set();
  const imp = readJsonIfExists(path.join(dir, 'improve.json')) || {};
  for (const r of [imp.target, imp.fork]) if (r) repos.add(String(r).toLowerCase());
  const si = effectiveOf(dir)?.config?.selfImprove;
  if (si && (si.mode ?? 'on') === 'on') {
    try { const r = resolveTarget({ orgTarget: si.target }).repo; if (r) repos.add(r.toLowerCase()); } catch { /* no target resolved */ }
  }
  return repos;
}

export const meta = {
  name: 'resolve-thread',
  usage: [
    'resolve-thread <runId> <owner/repo#n> <threadId|rootCommentId> --reason "<accepted: ...>"    (resolves one review thread of a tracked PR, or of an improve/* PR on the improvement target, after the reviewer accepted the change: refused when the thread is resolved or its last comment is ours; logged to logs/orchestrator.jsonl)',
  ],
};

export const run = async ([runId, key, target, ...rest]) => {
  const usage = 'resolve-thread <runId> <owner/repo#n> <threadId|rootCommentId> --reason "<accepted: ...>"';
  if (!key || !target || target.startsWith('-') || !prThreads.parsePrKey(key)) throw new UsageError(usage);
  const { values } = parseArgs({ args: rest, options: { reason: { type: 'string' } } });
  if (!values.reason?.trim()) throw new UsageError(usage);
  const { dir } = runCtx(runId);
  out(await prThreads.resolveThread({ runDir: dir, key, target, reason: values.reason, selfLogin: runSelfLogin(dir), improveRepos: improveReposOf(dir) }));
};
