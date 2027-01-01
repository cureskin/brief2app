// The brief2app server plugin for opencode 2.x (https://opencode.ai/docs/build/plugins/server), the counterpart of
// hooks/hooks.json. It maps opencode's events onto the guards that Claude Code's hooks run, so the rules stay in one
// place (hooks/scripts/*.mjs and lib/) and only the input shape and the way a decision is delivered differ:
//
//   Claude Code hook                       opencode
//   PreToolUse (policy-guard, git-guard)   tool hook `execute.before`: a denial throws, which fails that one tool call
//                                          with the same message. It runs for every session, subagents included, in
//                                          the tool runner itself (opencode 2 source: core/src/tool.ts).
//   SessionStart (install-deps)            plugin `setup`: ensureDeps into the opencode data dir
//   SubagentStop (artifact-check)          `session.status` idle of a child session: a failing result is sent back to
//                                          the agent as a new prompt (at most MAX_REPROMPTS times per session)
//   Stop, SubagentStop (budget-check)      `session.status` idle: token usage of the session's assistant messages goes
//                                          into the ledger, then the budget check runs (a hard stop marks the run
//                                          blocked, and policy-guard then denies `subagent` calls)
//
// Not available on opencode: the open background shell check at agent stop (it needs Claude Code transcripts). The
// plugin is plain JS on purpose (no @opencode/plugin package: `Plugin.define` only returns its argument).
import path from 'node:path';
import { ensureDeps } from '../../infra/deps-install.mjs';
import { runtime, dataDirs } from '../index.mjs';

export const PLUGIN_ID = 'brief2app.install';
export const MAX_REPROMPTS = 3;

/** `developer` from `developer`, `leadership/architect` or `brief2app:review:code-reviewer`. */
export const roleOf = (agent) => String(agent ?? '').split(/[:/]/).pop();

const PATCH_HEADER = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

/** The files an opencode `patch` call touches, from the `*** Add|Update|Delete File:` and `*** Move to:` headers. */
export const patchPaths = (patchText) => [...String(patchText ?? '').matchAll(PATCH_HEADER)].map((m) => m[1].trim());

/**
 * An opencode `execute.before` event as the hook input the guards read (tool_name, tool_input, cwd, agent_type):
 * `shell` is Bash, `edit` Edit, `write` Write, `patch` MultiEdit (with its paths and its text), `subagent` Agent.
 * Any other tool keeps its own name, so the run-wide checks (STOP, a corrupt marker) still apply to it.
 */
export function toGuardInput(event, directory) {
  const input = event.input && typeof event.input === 'object' ? event.input : {};
  const base = { agent_type: roleOf(event.agent), agent_id: event.sessionID, cwd: directory };
  switch (event.tool) {
    case 'shell':
      return { ...base, tool_name: 'Bash', cwd: input.workdir ? path.resolve(directory, input.workdir) : directory, tool_input: { command: input.command, run_in_background: input.background === true, timeout: input.timeout } };
    case 'edit':
      return { ...base, tool_name: 'Edit', tool_input: { file_path: input.path, new_string: input.newString } };
    case 'write':
      return { ...base, tool_name: 'Write', tool_input: { file_path: input.path, content: input.content } };
    case 'patch':
      return { ...base, tool_name: 'MultiEdit', tool_input: { paths: patchPaths(input.patchText), content: input.patchText } };
    case 'subagent':
      return { ...base, tool_name: 'Agent', tool_input: input };
    default:
      return { ...base, tool_name: event.tool, tool_input: input };
  }
}

/** The reason of a guard's denial (hooks/scripts/_hook.mjs `deny`), or null for an allow. Anything else is an error. */
export function denialReason(result) {
  if (!result?.stdout) return null;
  const out = JSON.parse(result.stdout);
  const decision = out.hookSpecificOutput;
  if (!decision) return null;
  if (decision.permissionDecision !== 'deny') throw new Error(`unexpected guard decision ${JSON.stringify(decision.permissionDecision)}`);
  return decision.permissionDecisionReason;
}

/** Text of the last assistant message of a session's context that has any (the agent's final answer). */
export function lastAssistantText(messages = []) {
  for (const m of [...messages].reverse()) {
    if (m?.type !== 'assistant') continue;
    const text = (m.content ?? []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n').trim();
    if (text) return text;
  }
  return '';
}

/**
 * Ledger entries for the finished assistant messages not yet in `seen` (message id -> counted): the shape
 * hooks/scripts/budget-check.mjs records, each with the `seen` checkpoint to store once the entry is written.
 * opencode reports the cost of a message itself, so it is the entry's `usd`.
 */
export function usageItems(messages, seen, { role, phase, agentId, taskId } = {}) {
  const int = (n) => Math.max(0, Math.round(Number(n) || 0));
  return messages
    .filter((m) => m?.type === 'assistant' && m.id && m.tokens && m.time?.completed && !(m.id in seen))
    .map((m) => ({
      entry: {
        role, runtime: 'opencode', model: `${m.model?.providerID ?? 'unknown'}/${m.model?.id ?? 'unknown'}`,
        inputTokens: int(m.tokens.input), outputTokens: int(m.tokens.output) + int(m.tokens.reasoning),
        cacheReadTokens: int(m.tokens.cache?.read), cacheWriteTokens: int(m.tokens.cache?.write),
        ...(Number.isFinite(m.cost) && m.cost >= 0 ? { usd: m.cost } : {}),
        ...(phase ? { phase } : {}), ...(agentId ? { agentId } : {}), ...(taskId ? { taskId } : {}),
      },
      seen: { [m.id]: true },
    }));
}

/** The guards, loaded together: they import ajv and yaml, which `ensureDeps` must have made resolvable first. */
export async function loadGuards() {
  const [policy, git, artifact, budget, registry, budgetLib] = await Promise.all([
    import('../../../hooks/scripts/policy-guard.mjs'), import('../../../hooks/scripts/git-guard.mjs'),
    import('../../../hooks/scripts/artifact-check.mjs'), import('../../../hooks/scripts/budget-check.mjs'),
    import('../../core/delivery/agents-registry.mjs'), import('../../core/budget/budget.mjs'),
  ]);
  return { policy: policy.decide, git: git.decide, artifact: artifact.decide, budget: budget.decide, agentTask: registry.agentTask, registryFile: registry.registryFile, ledgerPhase: budgetLib.ledgerPhase };
}

/**
 * The handlers of one plugin instance. `ctx` is the plugin context (location, session), `guards` from loadGuards()
 * (or fakes in tests), `env` the process env with the runtime and project root pinned.
 */
export function createHandlers({ ctx, guards, env, onError = () => {} }) {
  const directory = ctx.location.directory;
  const reprompts = new Map();
  const chains = new Map();

  /** execute.before: run policy-guard then git-guard; a denial, or a guard that fails, throws and so blocks the call. */
  async function beforeTool(event) {
    const input = toGuardInput(event, directory);
    for (const decide of [guards.policy, guards.git]) {
      let reason;
      try {
        reason = denialReason(decide(input, { env }));
      } catch (err) {
        throw new Error(`brief2app hook error: ${err.message} (failing closed)`, { cause: err });
      }
      if (reason) throw new Error(reason);
    }
  }

  const blockOf = (result) => {
    const out = result?.stdout ? JSON.parse(result.stdout) : null;
    return out?.decision === 'block' ? out.reason : null;
  };

  async function checkIdle(sessionID) {
    const [session, messages] = await Promise.all([ctx.session.get({ sessionID }), ctx.session.context({ sessionID })]);
    const sub = Boolean(session.parentID);
    const role = sub ? roleOf(session.agent) : 'orchestrator';
    const input = {
      hook_event_name: sub ? 'SubagentStop' : 'Stop', agent_type: sub ? role : undefined, agent_id: sessionID,
      last_assistant_message: lastAssistantText(messages), cwd: directory,
    };
    const reason = sub ? blockOf(guards.artifact(input, { env })) : null;
    guards.budget(input, {
      env,
      usageItems: (seen, { phase, runDir }) => {
        let taskId;
        try { taskId = guards.agentTask(guards.registryFile(runDir), sessionID)?.taskId; } catch { /* the registry is optional */ }
        return usageItems(messages, seen, { role, phase, agentId: sessionID, taskId });
      },
    });
    if (reason && (reprompts.get(sessionID) ?? 0) < MAX_REPROMPTS) {
      reprompts.set(sessionID, (reprompts.get(sessionID) ?? 0) + 1);
      await ctx.session.prompt({ sessionID, text: reason });
    }
  }

  /** session.status idle: handled one at a time per session, errors reported, never thrown into the event loop. */
  function onIdle(sessionID) {
    const next = (chains.get(sessionID) ?? Promise.resolve()).then(() => checkIdle(sessionID)).catch((err) => onError(err, sessionID));
    chains.set(sessionID, next);
    return next;
  }

  return { beforeTool, onIdle };
}

/**
 * Plugin setup: bring the generated agents, skills and commands up to date with the plugin (lib/core/setup/session-start.mjs: setup migrations, ADR-034 refresh, ADR-036 mirror;
 * loaded here because it needs the dependencies `ensureDeps` just installed). Returns the lines to show; never throws.
 */
export async function syncGeneratedAgents(directory) {
  try {
    const { context, loadConfig } = await import('../../core/profiles/agent-sync.mjs');
    const { sessionStart } = await import('../../core/setup/session-start.mjs');
    const env = pluginEnv(directory);
    return (await sessionStart({ ctx: context({ root: directory, env, config: await loadConfig({ root: directory, env }) }) })).warnings;
  } catch (err) {
    return [`could not check the generated agents: ${err.message}`];
  }
}

/** The environment the guards run with: this runtime, and the directory opencode runs in as the project root. */
export const pluginEnv = (directory, env = process.env) => ({ ...env, B2A_RUNTIME: 'opencode', B2A_PROJECT_DIR: directory });

/**
 * The guards and checks of one plugin instance: the `execute.before` hook and the idle-session checks. Returns the cleanup
 * function opencode calls when the plugin unloads. Shared by the pointer plugin and the package plugin (opencode-package.mjs).
 */
export async function startGuards({ ctx, env, loadGuardsImpl = loadGuards }) {
  const guards = await loadGuardsImpl();
  const handlers = createHandlers({
    ctx, guards, env,
    onError: (err, sessionID) => process.stderr.write(`brief2app plugin: ${sessionID}: ${err.message}\n`),
  });
  await ctx.tool.hook('execute.before', handlers.beforeTool);
  const controller = new AbortController();
  void (async () => {
    for await (const event of ctx.event.subscribe({ types: ['session.status'], signal: controller.signal })) {
      if (event.data?.status?.type === 'idle') handlers.onIdle(event.data.sessionID);
    }
  })().catch((err) => { if (!controller.signal.aborted) process.stderr.write(`brief2app plugin: event stream ended: ${err.message}\n`); });
  return () => controller.abort();
}

/**
 * The plugin definition the pointer file of `brief2app opencode install` loads (`export default` of opencode/plugin.mjs): an
 * id and `setup(ctx)`. `root` is the brief2app folder (where hooks/ and node_modules live); the rest is injectable for tests.
 * Its id differs from the package plugin's, so both can load in one opencode without a clash (opencode-package.mjs defers then).
 */
export function definition({ root, loadGuardsImpl = loadGuards, ensure = ensureDeps, syncAgents = syncGeneratedAgents } = {}) {
  return {
    id: PLUGIN_ID,
    async setup(ctx) {
      const directory = ctx.location.directory;
      process.env.B2A_RUNTIME = 'opencode';
      ensure({ root, data: runtime().dataDir(), also: dataDirs() });
      for (const line of await syncAgents(directory)) process.stderr.write(`brief2app plugin: ${line}\n`);
      return startGuards({ ctx, env: pluginEnv(directory), loadGuardsImpl });
    },
  };
}
