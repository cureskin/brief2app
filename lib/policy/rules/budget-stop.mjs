import fs from 'node:fs';
import path from 'node:path';
import { readJsonSafe } from '../../core/run/active-run.mjs';
import { record, check, ledgerPhase } from '../../core/budget/budget.mjs';
import { writeJson } from '../../util/fsutil.mjs';

/** ledger-seen.json: {messageId: usage counted}. Legacy format (array of ids) migrates on read. */
function seenUsage(runDir) {
  const f = path.join(runDir, 'ledger-seen.json');
  const raw = readJsonSafe(f) || {};
  return { file: f, map: Array.isArray(raw) ? Object.fromEntries(raw.map((id) => [id, null])) : raw };
}

/**
 * When an agent or the session stops: record the token usage the host reports (`facts.collectUsage`), then check the
 * run and phase budgets. Runs are unlimited unless the org config or `budget raise` sets a limit; only then: at 80 %
 * warn, at 100 % mark the run blocked (budget), after which budget-spawn refuses further Agent calls. A warning, never a block.
 */
export const budgetStop = {
  id: 'budget-stop',
  events: ['agent.stop', 'session.stop'],
  check(event, facts) {
    const run = facts.run;
    if (!run?.dir || !fs.existsSync(run.dir)) return null;
    const state = facts.state || {};
    const effective = facts.effective;
    const seen = seenUsage(run.dir);
    const items = facts.collectUsage ? facts.collectUsage(event, seen.map, { phase: ledgerPhase(state), runDir: run.dir, effective }) : [];
    // Checkpoint after each ledger append: a failed append leaves its ids uncounted (retried next time).
    for (const { entry, seen: counted } of items) {
      record(run.dir, entry);
      Object.assign(seen.map, counted);
      writeJson(seen.file, seen.map);
    }
    const result = check(run.dir, { budgets: effective?.config?.budgets, overrides: state.budgetOverrides, phase: state.currentPhase });
    if (result.level === 'ok') return null;
    if (result.level === 'stop' && state.status !== 'blocked') {
      state.status = 'blocked';
      state.blockedReason = 'budget';
      state.updatedAt = new Date().toISOString();
      writeJson(path.join(run.dir, 'run-state.json'), state);
    }
    const prefix = result.level === 'stop' ? 'brief2app: run blocked: budget. ' : 'brief2app budget warning: ';
    return { action: 'warn', ruleId: `budget-stop.${result.level}`, reason: prefix + result.messages.join('; ') };
  },
};
