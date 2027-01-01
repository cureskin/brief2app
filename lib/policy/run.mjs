import { hookLog } from '../core/run/active-run.mjs';
import { evaluate } from './engine.mjs';
import { createFacts } from './facts.mjs';
import { GUARDS } from './rule-sets.mjs';

/**
 * Evaluate one guard on an event and log what it decided in the run's hooks.jsonl.
 * `ports` are the host's: `exec`, `env`, `pluginRoot`, and for stop events `readTranscript` and `collectUsage`.
 *
 * @param {keyof typeof GUARDS} guard
 * @param {import('./event.mjs').PolicyEvent} event
 * @returns {import('./event.mjs').Decision}
 */
export function decideWith(guard, event, ports = {}) {
  const facts = Object.assign(createFacts(event, ports), { readTranscript: ports.readTranscript, collectUsage: ports.collectUsage });
  const decision = evaluate(event, facts, GUARDS[guard].rules);
  if (decision.action !== 'allow') {
    hookLog(facts.run, { role: guard, tool: event.tool, ...(event.agentType ? { agent: event.agentType } : {}), decision: decision.action, ruleId: decision.ruleId, reason: decision.reason });
  }
  return decision;
}
