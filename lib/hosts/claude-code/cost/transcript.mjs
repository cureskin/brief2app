// Claude adapter cost source (ADR-026, ADR-007): token usage from Claude Code transcripts, read through the runtime
// adapter's usage() (lib/hosts/claude-code/transcripts.mjs parses them). It is what the budget hook records into the
// ledger, so it is the source local budgets are checked against under Claude Code. Each entry is tagged with the
// runtime and, for a subagent in the running-agents registry or its history, with the task.
import { agentTask, registryFile } from '../../../core/delivery/agents-registry.mjs';

export const ID = 'claude-transcript';

/**
 * Ledger entries for the usage of `transcript` not yet counted in `seen`, one per model, each with the `seen`
 * checkpoint to store once that entry is written (a failed write leaves its ids uncounted, retried next time).
 * @returns {Array<{ entry: object, seen: object }>}
 */
function collect({ rt, runDir, transcript, seen = {}, role, phase, agentId } = {}) {
  const usage = rt?.usage({ transcript, seen });
  if (!usage) return [];
  let taskId = null;
  if (agentId && runDir) {
    try { taskId = agentTask(registryFile(runDir), agentId)?.taskId ?? null; } catch { taskId = null; }
  }
  return Object.entries(usage.byModel).map(([model, t]) => ({
    entry: {
      role, model, ...t, runtime: rt.id,
      ...(phase ? { phase } : {}), ...(agentId ? { agentId } : {}), ...(taskId ? { taskId } : {}),
    },
    seen: usage.seenByModel[model],
  }));
}

export const source = Object.freeze({
  id: ID,
  available: (rt) => Boolean(rt?.capabilities?.has('subagentTranscripts')),
  collect,
  tagEnv: () => ({}),
});
