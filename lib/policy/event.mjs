/**
 * The host-neutral input of the policy engine. A host shim builds it from its own hook or plugin event
 * (lib/hosts/<id>/ `toEvent`); rules never see a host's field names.
 *
 * @typedef {object} PolicyEvent
 * @property {'tool.before'|'agent.stop'|'session.stop'} kind  a tool call about to run, a subagent returning, a session ending
 * @property {string} projectRoot        the project the run lives in
 * @property {string} [tool]             the tool name as the host calls it (Bash, Edit, Write, Agent, ...)
 * @property {object} [toolInput]        the tool's arguments
 * @property {string} [cwd]              working directory of the call
 * @property {string} [agentType]        role of the calling subagent, when the call comes from one
 * @property {string} [agentId]          id of the calling subagent
 * @property {string} [transcriptPath]   the subagent's transcript, when the host keeps one
 * @property {string} [sessionTranscriptPath]  the main session's transcript, when the host keeps one
 * @property {string} [lastMessage]      the subagent's final message (agent.stop)
 *
 * @typedef {object} Rule
 * @property {string} id                 stable id, logged with every decision
 * @property {Array<PolicyEvent['kind']>} events
 * @property {(event: PolicyEvent, facts: object) => (string | {ruleId?: string, action?: string, reason: string} | null)} check  a reason, or null to pass
 *
 * @typedef {{action: 'allow'} | {action: 'deny' | 'block' | 'warn', ruleId: string, reason: string}} Decision
 */
export const EVENT_KINDS = Object.freeze(['tool.before', 'agent.stop', 'session.stop']);
