import { isPollingLoop, isBlindSleep, isForegroundRole, isPatternKill } from '../../core/delivery/agent-health.mjs';

export const FOREGROUND_RULE = 'developers and integrators run every command in the foreground: set the Bash timeout to 600000 ms, '
  + 'split long suites (one e2e or integration file per command, related unit tests), and never use run_in_background, &, nohup '
  + 'or a polling loop (until/while ... sleep) or a blind sleep before reading a log. If the tool moves a command to the background, wait for its completion '
  + 'notification, read the output once, and never return while it runs.';

export const PATTERN_KILL_RULE = "pattern kills (pkill, killall, kill $(pgrep …), fuser -k) can stop other developers' processes: "
  + 'stop Nx with NX_DAEMON=false or `npx nx daemon --stop`, stop servers through the runner that started them';

/** Foreground and no-pattern-kill rules for developer and integrator subagents (the event's `agentType`); null when allowed. */
export function foregroundReason(event) {
  if (event.tool !== 'Bash' || !isForegroundRole(event.agentType)) return null;
  const ti = event.toolInput || {};
  if (ti.run_in_background === true) return `run_in_background is not allowed: ${FOREGROUND_RULE}`;
  if (isPollingLoop(ti.command)) return `polling loops are not allowed: ${FOREGROUND_RULE}`;
  if (isBlindSleep(ti.command)) return `sleep of 5 s or more is not allowed (a blind wait for a log ends late or too early): ${FOREGROUND_RULE}`;
  if (isPatternKill(ti.command)) return `${PATTERN_KILL_RULE}, or by the PID that runner reported.`;
  return null;
}

export const foreground = {
  id: 'foreground',
  events: ['tool.before'],
  check: (event, facts) => (facts.run?.dir ? foregroundReason(event) : null),
};
