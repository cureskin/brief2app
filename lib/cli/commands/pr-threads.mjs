import * as prThreads from '../../core/delivery/pr-threads.mjs';
import { UsageError } from '../shared/errors.mjs';
import { out } from '../shared/io.mjs';
import { runCtx } from '../shared/run-context.mjs';
import { runSelfLogin } from '../shared/delivery.mjs';

export const run = async ([runId, key, ...rest]) => {
  const usage = 'pr-threads <runId> <owner/repo#n>';
  if (!key || rest.length || !prThreads.parsePrKey(key)) throw new UsageError(usage);
  const { dir } = runCtx(runId);
  const r = await prThreads.checkThreads({ runDir: dir, key, selfLogin: runSelfLogin(dir) });
  out(r);
  if (r.open || !r.complete) process.exitCode = prThreads.EXIT_UNANSWERED;
};
