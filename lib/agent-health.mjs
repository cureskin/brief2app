// Runtime-neutral checks for the continuous delivery flow: shell commands that poll or wait blindly, roles that
// must run in the foreground, and stable keys for reported stalls. Reading a host's agent transcripts is the
// runtime adapter's job (Claude Code: lib/runtime/claude-transcripts.mjs; see docs/ADAPTERS.md). The run's registry of
// running agents (agents-running.json) is runtime-neutral, so its check lives here and every runtime runs it.
import { segments, stripPrefix, SUBST } from '../hooks/scripts/shell-parse.mjs';
import { readRegistry } from './agents-registry.mjs';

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

// Commands that stop processes by name or port, not by a PID the caller started: on a shared machine they hit
// other developers' servers, test runners and Nx daemons.
const PATTERN_KILLERS = new Set(['pkill', 'killall', 'killall5', 'kill-port']);
// `kill $(pgrep …)`, `kill `pidof …``, `pgrep … | xargs kill`: PIDs found by name or port, then killed.
const FINDER = String.raw`(?:\S*/)?(?:pgrep|pidof|lsof|ps|fuser|pstree)\b`;
const KILL_SUBST = new RegExp(String.raw`\bkill\b[^;&|\n]*?(?:\$\(|\x60)\s*` + FINDER);
const XARGS_KILL = new RegExp(FINDER + String.raw`[^;&\n]*\|\s*xargs\b[^;&|\n]*\bkill`);
const SH_C = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const cmdName = (word) => String(word || '').split('/').pop();

/** One parsed segment's command words without env assignments and launchers (the raw words for an unknown launcher form). */
function commandWords(seg) {
  try { return stripPrefix(seg); } catch { return seg; }
}

/** The tool an `npx x`, `pnpx x`, `npm exec x` or `yarn exec x` segment runs, else the segment's own command. */
function toolOf(w) {
  const cmd = cmdName(w[0]);
  if (cmd === 'npx' || cmd === 'pnpx') return cmdName(w.slice(1).find((a) => !a.startsWith('-')));
  if (['npm', 'pnpm', 'yarn'].includes(cmd) && w[1] === 'exec') return cmdName(w.slice(2).find((a) => !a.startsWith('-')));
  return cmd;
}

function patternKillIn(command, depth) {
  let segs;
  try { segs = segments(command); } catch { return /(?:^|[;&|(\s])(?:pkill|killall5?|kill-port|fuser\s+(?:-\S*\s+)*-\w*k)\b/.test(command); }
  for (const w of segs.map(commandWords).filter((x) => x.length)) {
    const cmd = cmdName(w[0]);
    if (PATTERN_KILLERS.has(toolOf(w))) return true;
    if (cmd === 'fuser' && w.slice(1).some((a) => a === '--kill' || /^-[a-zA-Z]*k/.test(a))) return true;
    if (cmd === 'kill' && w.some((a) => a.includes(SUBST)) && KILL_SUBST.test(command)) return true;
    if (cmd === 'xargs' && w.slice(1).some((a) => ['kill', 'pkill', 'killall'].includes(cmdName(a))) && XARGS_KILL.test(command)) return true;
    if (depth < 3 && SH_C.has(cmd)) {
      const i = w.indexOf('-c');
      if (i > 0 && w[i + 1] && patternKillIn(w[i + 1], depth + 1)) return true;
    }
    if (depth < 3 && cmd === 'eval' && patternKillIn(w.slice(1).join(' '), depth + 1)) return true;
  }
  return false;
}

/**
 * A process kill by name or port rather than by a known PID: `pkill`, `killall`, `fuser -k`, `npx kill-port`,
 * `kill $(pgrep|pidof|lsof …)` and `pgrep … | xargs kill`, also behind env, launchers and `bash -c`.
 * Quoted text (`echo "pkill"`, a commit message) is not a kill; `kill <pid>` and `kill $(cat app.pid)` are allowed.
 */
export function isPatternKill(command) {
  const c = String(command || '');
  return c.trim() !== '' && patternKillIn(c, 0);
}

/** Roles that must run their commands in the foreground: developers (incl. <repo>-developer) and integrators. */
export function isForegroundRole(agentType) {
  const name = String(agentType || '').split(':').pop();
  return name === 'developer' || name.endsWith('-developer') || name === 'integrator' || name.endsWith('-integrator');
}

const minutesSince = (iso, now) => (iso ? Math.floor((now - Date.parse(iso)) / 60000) : null);

/**
 * Registry entries (`agents-running.json`) with no transcript activity for `staleMinutes`, as `unknown-liveness`
 * flags: the registry says they run, but nothing shows it, so they are never reported healthy. An agent started less
 * than `staleMinutes` ago is not judged yet. An agent already flagged from its transcript gets the registry fields.
 * `activity` maps agent id to the last transcript change (ms); a runtime without transcripts passes an empty map.
 */
export function registryFlags({ registry, activity = new Map(), flagged = [], now, staleMinutes }) {
  const out = [];
  const byId = new Map(flagged.map((f) => [f.agentId, f]));
  for (const [agentId, e] of Object.entries(registry.agents)) {
    const fields = { taskId: e.taskId ?? null, lane: e.lane ?? null, role: e.role ?? null, phase: e.phase ?? null, startedAt: e.startedAt ?? null, worktree: e.worktree ?? null };
    if (byId.has(agentId)) { Object.assign(byId.get(agentId), fields); continue; }
    const last = Math.max(activity.get(agentId) ?? -Infinity, Date.parse(e.startedAt) || -Infinity);
    if (now - last < staleMinutes * 60000) continue;
    const seen = activity.has(agentId) ? new Date(activity.get(agentId)).toISOString() : null;
    out.push({ agentId, agentType: e.role ?? null, reasons: ['unknown-liveness'], ...fields, lastActivityAt: seen, lastActivityMinutes: minutesSince(seen, now) });
  }
  return out;
}

/** Registry-only stall check, for a runtime without agent transcripts: every registered agent older than `staleMinutes`. */
export function checkRegistry({ registryFile, now = Date.now(), staleMinutes = HEALTH_DEFAULTS.staleMinutes } = {}) {
  const registry = registryFile ? readRegistry(registryFile) : { agents: {} };
  return { flagged: registryFlags({ registry, now, staleMinutes }) };
}

/** Stable keys of the flagged set (agent and reasons), to report each stall once. */
export const stallKeys = (flagged) => flagged.map((f) => `${f.agentId}:${f.reasons.join(',')}`).sort();
