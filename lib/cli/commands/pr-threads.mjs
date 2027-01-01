import * as prThreads from '../../core/delivery/pr-threads.mjs';
import { UsageError } from '../shared/errors.mjs';
import { out } from '../shared/io.mjs';
import { runCtx } from '../shared/run-context.mjs';
import { runSelfLogin } from '../shared/delivery.mjs';

export const meta = {
  name: 'pr-threads',
  usage: [
    'pr-threads <runId> <owner/repo#n>    (read-only GraphQL: every review thread of the PR, all pages; a thread is done only when resolved; prints {pr, checkedAt, complete, open, resolved, replyOrResolve, wait, unresolved: [{id, threadId, path, line, author, title, outdated, lastId, lastAuthor, lastText, action: reply_or_resolve|wait}], unanswered: <the reply_or_resolve ones>}, writes artifacts/pr-threads/<owner>__<repo>__<n>.json; exits 2 while any thread is unresolved or not every page was read)',
  ],
};

export const run = async ([runId, key, ...rest]) => {
  const usage = 'pr-threads <runId> <owner/repo#n>';
  if (!key || rest.length || !prThreads.parsePrKey(key)) throw new UsageError(usage);
  const { dir } = runCtx(runId);
  const r = await prThreads.checkThreads({ runDir: dir, key, selfLogin: runSelfLogin(dir) });
  out(r);
  if (r.open || !r.complete) process.exitCode = prThreads.EXIT_UNANSWERED;
};
