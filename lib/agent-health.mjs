// Runtime-neutral checks for the continuous delivery flow: shell commands that poll or wait blindly, roles that
// must run in the foreground, and stable keys for reported stalls. Reading a host's agent transcripts is the
// runtime adapter's job (Claude Code: lib/runtime/claude-transcripts.mjs; see docs/ADAPTERS.md).

export const HEALTH_DEFAULTS = Object.freeze({ staleMinutes: 30, withinHours: 6 });

// `until`/`while` in command position (start, after a separator, quote or keyword) ...
const LOOP_START = /(?:^|[;&|(){}\n'"`]|\bdo\b|\bthen\b|\belse\b)\s*(until|while)\s/;
// ... whose body (after `do`) sleeps, or a loop handed to `timeout N bash -c '...'`.
const TIMEOUT_LOOP = /\btimeout\s+(?:-\S+\s+(?:\d\S*\s+)?)*\S+\s+(?:ba|z|da)?sh\s+-c\s+['"]?\s*until\s/;

/** A shell polling loop: `until|while ... sleep ...`, or `timeout N bash -c 'until ...'`. */
export function isPollingLoop(command) {
  const c = String(command || '');
  if (TIMEOUT_LOOP.test(c)) return true;
  const m = LOOP_START.exec(c);
  return !!m && /\bdo\b[\s\S]*\bsleep\b/.test(c.slice(m.index));
}

// `sleep N` (N >= 5 seconds, or a minute/hour suffix) in command position: a blind wait before reading a log.
const BLIND_SLEEP = /(?:^|[;&|(){}\n]|\bdo\b|\bthen\b)\s*sleep\s+(\d+(?:\.\d+)?)([smhd]?)\b/g;

/** A blind wait of 5 s or more (`sleep 150; tail log`), which ends late or too early; developers wait for the command. */
export function isBlindSleep(command) {
  for (const m of String(command || '').matchAll(BLIND_SLEEP)) {
    const secs = Number(m[1]) * ({ '': 1, s: 1, m: 60, h: 3600, d: 86400 })[m[2]];
    if (secs >= 5) return true;
  }
  return false;
}

/** Roles that must run their commands in the foreground: developers (incl. <repo>-developer) and integrators. */
export function isForegroundRole(agentType) {
  const name = String(agentType || '').split(':').pop();
  return name === 'developer' || name.endsWith('-developer') || name === 'integrator' || name.endsWith('-integrator');
}

/** Stable keys of the flagged set (agent and reasons), to report each stall once. */
export const stallKeys = (flagged) => flagged.map((f) => `${f.agentId}:${f.reasons.join(',')}`).sort();
