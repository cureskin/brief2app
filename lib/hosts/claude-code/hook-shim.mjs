// Claude Code enforcement shim (docs/ADAPTERS.md, ADR-040): Claude Code runs a hook as a process that reads the hook
// JSON on stdin and answers on stdout. This file turns that JSON into a PolicyEvent, runs the guard's rules
// (lib/policy) and turns the Decision into Claude Code's answer; hooks/scripts/*.mjs only call runClaudeHook.
// Hooks must be fast (<200ms), read only local files, never use the network.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defaultExec } from '../../infra/proc.mjs';
import { decideWith } from '../../policy/run.mjs';
import { GUARDS } from '../../policy/rule-sets.mjs';
import { selectSources, uses, SOURCES } from '../../core/cost/index.mjs';
import { runtime, sharedDataDir } from '../index.mjs';
import { readTranscript } from './transcripts.mjs';

const PLUGIN_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

/** Hook JSON from stdin (fd 0 by default). */
export function readInput(stdin = 0) {
  const raw = fs.readFileSync(stdin, 'utf8');
  try {
    return JSON.parse(raw || '{}');
  } catch (err) {
    throw new Error(`hook input is not JSON: ${err.message}`, { cause: err });
  }
}

/** Project root from the runtime adapter (Claude Code: CLAUDE_PROJECT_DIR), else the hook input's cwd. */
export function projectRootOf(input, env = process.env) {
  return runtime(env).projectRoot(input.cwd || process.cwd());
}

/** PolicyEvent of a Claude Code hook input; `guard` decides the event kind. */
export function toEvent(guard, input, env = process.env) {
  const kind = guard === 'artifact-check' ? 'agent.stop'
    : guard === 'budget-check' ? (input.hook_event_name === 'SubagentStop' ? 'agent.stop' : 'session.stop')
      : 'tool.before';
  return {
    kind,
    projectRoot: projectRootOf(input, env),
    tool: input.tool_name,
    toolInput: input.tool_input,
    cwd: input.cwd,
    agentType: input.agent_type,
    agentId: input.agent_id,
    transcriptPath: input.agent_transcript_path,
    sessionTranscriptPath: input.transcript_path,
    lastMessage: input.last_assistant_message,
  };
}

/** Token usage of the transcript of the stopping agent or session, as ledger entries (Claude Code hooks read transcripts; telemetry.source can turn that off). */
function claudeUsage(env) {
  return (event, seen, { phase, runDir, effective }) => {
    const rt = runtime({ ...env, B2A_RUNTIME: 'claude-code' });
    const transcript = event.kind === 'agent.stop' ? event.transcriptPath : event.sessionTranscriptPath;
    const role = event.kind === 'agent.stop' ? String(event.agentType || 'subagent').split(':').pop() : 'orchestrator';
    const wanted = uses(selectSources({ rt, telemetry: effective?.config?.telemetry }), 'claude-transcript');
    if (!wanted || !transcript || !fs.existsSync(transcript)) return [];
    return SOURCES['claude-transcript'].collect({ rt, runDir, transcript, seen, role, phase, agentId: event.agentId });
  };
}

const PASS = Object.freeze({ exitCode: 0, stdout: '' });

/** Claude Code's answer to a Decision. */
export function toOutput(decision) {
  if (decision.action === 'allow') return PASS;
  if (decision.action === 'deny') {
    return { exitCode: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `brief2app: ${decision.reason}` } }) };
  }
  if (decision.action === 'warn') return { exitCode: 0, stdout: JSON.stringify({ systemMessage: decision.reason }) };
  return { exitCode: 0, stdout: JSON.stringify({ decision: 'block', reason: decision.reason }) };
}

/**
 * Decide on one hook input as the named guard would (the tests and runClaudeHook call this).
 * `usageItems(seen, { phase, runDir })` replaces the transcript reader for a host that reports usage another way.
 */
export function decideClaude(guard, input, { env = process.env, exec = defaultExec, pluginRoot = PLUGIN_ROOT, usageItems } = {}) {
  const event = toEvent(guard, input, env);
  if (guard === 'git-guard' && event.tool !== 'Bash') return PASS;
  const collectUsage = usageItems ? (_event, seen, ctx) => usageItems(seen, ctx) : claudeUsage(env);
  return toOutput(decideWith(guard, event, { exec, env, pluginRoot, cacheDir: sharedDataDir(env), readTranscript, collectUsage }));
}

/** Entry of a hook script: read the input, decide, answer; a crash fails closed (exit 2) or, for the budget check, only warns. */
export async function runClaudeHook(guard) {
  let result;
  try {
    result = decideClaude(guard, readInput());
  } catch (err) {
    const msg = `brief2app hook error: ${err.message}`;
    if (GUARDS[guard].failClosed) {
      process.stderr.write(`${msg} (failing closed)\n`);
      process.exit(2);
    }
    process.stdout.write(JSON.stringify({ systemMessage: `${msg} (ignored)` }));
    process.exit(0);
  }
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}

export const policyGuard = (input, opts) => decideClaude('policy-guard', input, opts);
export const gitGuard = (input, opts) => decideClaude('git-guard', input, opts);
export const artifactCheck = (input, opts) => decideClaude('artifact-check', input, opts);
export const budgetCheck = (input, opts) => decideClaude('budget-check', input, opts);
