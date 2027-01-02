// The policy engine (ADR-040): decisions are pure rules over a host-neutral event and lazily read facts; each host
// has a thin shim that turns its own event into a PolicyEvent and a Decision into its own deny output.
// The first rule that returns a reason decides (default allow), so the order of a rule set is its precedence.

/**
 * @param {import('./event.mjs').PolicyEvent} event
 * @param {object} facts  lazy facts of the run (lib/policy/facts.mjs)
 * @param {Array<import('./event.mjs').Rule>} rules
 * @param {'deny'|'block'} [action]  what a reason means for this event kind
 * @returns {import('./event.mjs').Decision}  a `warn` (the budget warning) is a reason the host shows and lets the call go on
 */
export function evaluate(event, facts, rules, action = event.kind === 'tool.before' ? 'deny' : 'block') {
  for (const rule of rules) {
    if (!rule.events.includes(event.kind)) continue;
    const hit = rule.check(event, facts);
    if (!hit) continue;
    return typeof hit === 'string'
      ? { action, ruleId: rule.id, reason: hit }
      : { action: hit.action ?? action, ruleId: hit.ruleId ?? rule.id, reason: hit.reason };
  }
  return { action: 'allow' };
}
