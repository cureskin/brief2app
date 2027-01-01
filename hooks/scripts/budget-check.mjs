#!/usr/bin/env node
// Stop / SubagentStop: record token usage from the transcript into ledger.jsonl, then
// check run/phase budgets. Runs are unlimited unless the org config (budgets.*) or the human
// (`budget raise`) sets a limit; only then: at 80% warn, at 100% mark the run blocked (budget) and
// the policy guard refuses further Agent calls. Fails open with a logged warning.
import fs from 'node:fs';
import path from 'node:path';
import { runHook, isMain, projectRootOf, activeRun, readJsonSafe, hookLog } from './_hook.mjs';
import { record, check, ledgerPhase } from '../../lib/core/budget/budget.mjs';
import { selectSources, uses, SOURCES } from '../../lib/core/cost/index.mjs';
import { runtime } from '../../lib/runtime/index.mjs';
import { writeJson } from '../../lib/util/fsutil.mjs';

/** ledger-seen.json: {messageId: usage counted}. Legacy format (array of ids) migrates on read. */
function seenUsage(runDir) {
  const f = path.join(runDir, 'ledger-seen.json');
  const raw = readJsonSafe(f) || {};
  return { file: f, map: Array.isArray(raw) ? Object.fromEntries(raw.map((id) => [id, null])) : raw };
}

/**
 * `usageItems(seen, { phase, runDir })` replaces the Claude transcript reader for a host that reports token usage
 * another way (the opencode plugin): it returns `[{ entry, seen }]` of the usage not yet counted.
 */
export function decide(input, { env = process.env, usageItems } = {}) {
  const projectRoot = projectRootOf(input, env);
  const run = activeRun(projectRoot);
  if (!run?.dir || !fs.existsSync(run.dir)) return { exitCode: 0, stdout: '' };
  const state = readJsonSafe(path.join(run.dir, 'run-state.json')) || {};
  const effective = readJsonSafe(path.join(run.dir, 'effective-config.json'));
  const isSub = input.hook_event_name === 'SubagentStop';
  const transcript = isSub ? input.agent_transcript_path : input.transcript_path;
  const role = isSub ? String(input.agent_type || 'subagent').split(':').pop() : 'orchestrator';

  // Claude Code's hooks read transcripts; telemetry.source can still turn that off.
  const rt = runtime({ ...env, B2A_RUNTIME: 'claude-code' });
  const transcripts = uses(selectSources({ rt, telemetry: effective?.config?.telemetry }), 'claude-transcript');
  const seen = seenUsage(run.dir);
  const items = usageItems
    ? usageItems(seen.map, { phase: ledgerPhase(state), runDir: run.dir })
    : transcripts && transcript && fs.existsSync(transcript)
      ? SOURCES['claude-transcript'].collect({ rt, runDir: run.dir, transcript, seen: seen.map, role, phase: ledgerPhase(state), agentId: input.agent_id })
      : [];
  // Checkpoint after each ledger append: a failed append leaves its ids uncounted (retried next time).
  for (const { entry, seen: counted } of items) {
    record(run.dir, entry);
    Object.assign(seen.map, counted);
    writeJson(seen.file, seen.map);
  }

  const result = check(run.dir, { budgets: effective?.config?.budgets, overrides: state.budgetOverrides, phase: state.currentPhase });
  if (result.level === 'ok') return { exitCode: 0, stdout: '' };
  hookLog(run, { role: 'budget-check', level: result.level, messages: result.messages });
  if (result.level === 'stop' && state.status !== 'blocked') {
    state.status = 'blocked';
    state.blockedReason = 'budget';
    state.updatedAt = new Date().toISOString();
    writeJson(path.join(run.dir, 'run-state.json'), state);
  }
  const prefix = result.level === 'stop' ? 'brief2app: run blocked: budget. ' : 'brief2app budget warning: ';
  return { exitCode: 0, stdout: JSON.stringify({ systemMessage: prefix + result.messages.join('; ') }) };
}

if (isMain(import.meta.url)) runHook((input) => decide(input), { failClosed: false });
