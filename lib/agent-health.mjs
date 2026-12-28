// Cheap stall detection for the continuous delivery flow: reads the session's subagent transcripts
// (<claude config>/projects/<project>/<session>/subagents/agent-*.jsonl) as plain JSON lines and flags
// agents that look stuck, so the orchestrator spends model tokens only when something is wrong. The run's
// runtime-neutral registry of running agents (agents-running.json) adds agents no transcript shows as active.
// It never reads tool output files, never prints transcript text beyond a short command preview.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonIfExists, writeJson } from './fsutil.mjs';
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

// The harness's own first words in a Bash tool result; anchored so output that merely quotes them does not count.
const BG_STARTED = /^\s*Command (?:running in background with ID: |(?:was moved|did not complete within its \d+s timeout and was moved) to the background \(ID: )([A-Za-z0-9_-]+)/;
const NOTIFICATION = /<task-id>([A-Za-z0-9_-]+)<\/task-id>[\s\S]*?<status>([a-z_]+)<\/status>/g;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('\n');
  return '';
}

function parseLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* partial last line while the agent writes */ }
  }
  return out;
}

const preview = (cmd) => String(cmd || '').replace(/\s+/g, ' ').trim().slice(0, 160);

/**
 * Summary of one subagent transcript (array of parsed JSON lines, in order):
 * last tool call time, polling-loop commands, background shells still open (started, no completion
 * notification, not stopped), whether the agent returned, and which shells were open when it did.
 */
export function analyzeTranscript(entries) {
  const toolUses = new Map();
  const open = new Map();
  let lastToolAt = null;
  let lastAt = null;
  let pollingLoops = 0;
  let lastLoop = null;
  let shellsStarted = 0;
  let returned = false;
  let returnedWithShells = [];
  const close = (id) => open.delete(id);
  const notifications = (text) => { for (const m of text.matchAll(NOTIFICATION)) if (m[2] !== 'running') close(m[1]); };
  for (const e of entries) {
    const at = e.timestamp || null;
    if (at) lastAt = at;
    if (e.type === 'assistant') {
      const content = Array.isArray(e.message?.content) ? e.message.content : [];
      const uses = content.filter((c) => c?.type === 'tool_use');
      for (const u of uses) {
        toolUses.set(u.id, u);
        lastToolAt = at || lastToolAt;
        returned = false;
        if (u.name === 'Bash' && isPollingLoop(u.input?.command)) { pollingLoops += 1; lastLoop = preview(u.input.command); }
        if (u.name === 'TaskStop' || u.name === 'KillShell' || u.name === 'KillBash') close(u.input?.task_id || u.input?.shell_id || u.input?.bash_id);
        if (u.name === 'SubagentHandback') { returned = true; returnedWithShells = [...open.keys()]; }
      }
      if (!uses.length && e.message?.stop_reason === 'end_turn') { returned = true; returnedWithShells = [...open.keys()]; }
    } else if (e.type === 'user') {
      const content = e.message?.content;
      if (typeof content === 'string') notifications(content);
      else if (Array.isArray(content)) {
        for (const c of content) {
          if (c?.type === 'tool_result') {
            // The structured result names the shell when there is one; older transcripts only have the text.
            const structured = e.toolUseResult && typeof e.toolUseResult === 'object';
            const id = structured ? e.toolUseResult.backgroundTaskId : BG_STARTED.exec(textOf(c.content))?.[1];
            if (id) {
              shellsStarted += 1;
              open.set(id, { id, startedAt: at, command: preview(toolUses.get(c.tool_use_id)?.input?.command) });
            }
          } else if (c?.type === 'text') notifications(c.text || '');
        }
      }
    } else if (e.type === 'attachment') {
      notifications(textOf(e.attachment?.prompt));
    }
  }
  return { lastToolAt, lastAt, pollingLoops, lastLoop, shellsStarted, openShells: [...open.values()], returned, returnedWithShells };
}

export function readTranscript(file) {
  return analyzeTranscript(parseLines(fs.readFileSync(file, 'utf8')));
}

/** Claude Code's transcript folder for a project: <config>/projects/<path with every non-alphanumeric as '-'>. */
export function projectTranscriptDir(projectRoot, env = process.env) {
  const base = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return path.join(base, 'projects', path.resolve(projectRoot).replace(/[^a-zA-Z0-9]/g, '-'));
}

/**
 * Agents the main session transcript reports as ended (`<task-notification>` with an agent id and a final status),
 * read incrementally from the byte offset kept in `cache` so a 100 MB transcript is read once.
 */
export function endedAgents(mainFile, cache = {}) {
  const ended = { ...(cache.ended || {}) };
  let offset = cache.file === mainFile ? cache.offset || 0 : 0;
  let size;
  try { size = fs.statSync(mainFile).size; } catch { return { ended, offset: 0, file: mainFile }; }
  if (size < offset) offset = 0;
  if (size > offset) {
    const fd = fs.openSync(mainFile, 'r');
    try {
      const buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      const text = buf.toString('utf8');
      const end = text.lastIndexOf('\n') + 1;
      for (const line of text.slice(0, end).split('\n')) {
        if (!line.includes('<task-notification>')) continue;
        let at = null;
        try { at = JSON.parse(line).timestamp || null; } catch { /* keep null */ }
        const unescaped = line.replace(/\\n/g, '\n').replace(/\\\//g, '/');
        for (const m of unescaped.matchAll(NOTIFICATION)) {
          if (/^a[0-9a-f]{12,}$/.test(m[1]) && m[2] !== 'running') ended[m[1]] = { status: m[2], at };
        }
      }
      offset += Buffer.byteLength(text.slice(0, end), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  }
  return { ended, offset, file: mainFile };
}

const minutesSince = (iso, now) => (iso ? Math.floor((now - Date.parse(iso)) / 60000) : null);

/**
 * Registry entries (`agents-running.json`) with no transcript activity for `staleMinutes`, as `unknown-liveness`
 * flags: the registry says they run, but nothing shows it, so they are never reported healthy. An agent started less
 * than `staleMinutes` ago is not judged yet. An agent already flagged from its transcript gets the registry fields.
 */
export function registryFlags({ registry, activity, flagged, now, staleMinutes }) {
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

/**
 * Flagged subagents of a session. An agent counts when its transcript changed within `withinHours` and the main
 * transcript does not report it ended after its last entry (an ended agent's shells are gone with it).
 * Running agent (not returned): flagged for no tool call
 * in `staleMinutes`, for any polling-loop command, or for a background shell open longer than `staleMinutes`.
 * Returned agent: flagged while a background shell it started is still open (it returned while a shell ran).
 * With `registryFile`, registered agents with no transcript activity for `staleMinutes` are flagged `unknown-liveness`.
 */
export function checkAgents({ dir, mainFile, cacheFile, registryFile, now = Date.now(), staleMinutes = HEALTH_DEFAULTS.staleMinutes, withinHours = HEALTH_DEFAULTS.withinHours }) {
  const registry = registryFile ? readRegistry(registryFile) : { agents: {} };
  const subDir = dir ? path.join(dir, 'subagents') : null;
  let names = [];
  let warning;
  try { names = fs.readdirSync(subDir).filter((n) => /^agent-.+\.jsonl$/.test(n)); } catch { warning = `no subagent transcripts in ${subDir}`; }
  const cache = cacheFile ? readJsonIfExists(cacheFile) || {} : {};
  const ended = mainFile && names.length ? endedAgents(mainFile, cache) : { ended: {} };
  if (cacheFile && mainFile && names.length) writeJson(cacheFile, ended);
  const flagged = [];
  const activity = new Map();
  for (const name of names) {
    const file = path.join(subDir, name);
    let mtime;
    try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
    const agentId = name.replace(/^agent-/, '').replace(/\.jsonl$/, '');
    activity.set(agentId, mtime);
    if (now - mtime > withinHours * 3600000) continue;
    const meta = readJsonIfExists(path.join(subDir, `agent-${agentId}.meta.json`)) || {};
    const t = readTranscript(file);
    const end = ended.ended[agentId];
    // Ended after its last entry: the session reaped the agent and its shells. Not running, nothing to flag.
    if (end && (!t.lastAt || !end.at || Date.parse(end.at) >= Date.parse(t.lastAt))) continue;
    const reasons = [];
    if (t.returned) {
      if (t.openShells.length) reasons.push('returnedWithShells');
    } else {
      const idle = minutesSince(t.lastToolAt, now);
      if (idle !== null && idle >= staleMinutes) reasons.push('idle');
      if (t.pollingLoops) reasons.push('pollingLoop');
      if (t.openShells.some((s) => minutesSince(s.startedAt, now) >= staleMinutes)) reasons.push('openShells');
    }
    if (!reasons.length) continue;
    flagged.push({
      agentId, agentType: meta.agentType || null, description: meta.description || null, reasons,
      lastToolAt: t.lastToolAt, lastToolMinutes: minutesSince(t.lastToolAt, now), pollingLoops: t.pollingLoops, lastLoop: t.lastLoop,
      shellsStarted: t.shellsStarted, openShells: t.openShells.map((s) => ({ ...s, minutes: minutesSince(s.startedAt, now) })),
      returned: t.returned,
    });
  }
  flagged.push(...registryFlags({ registry, activity, flagged, now, staleMinutes }));
  return warning ? { flagged, warning } : { flagged };
}

/** Same as checkAgents for a project and session id, using Claude Code's transcript layout. */
export function checkSession({ projectRoot, session, transcriptsDir, cacheFile, env = process.env, ...opts }) {
  if (!session) {
    const r = checkAgents({ ...opts });
    return { flagged: r.flagged, warning: 'no session id: pass --session or resume the run so its lock names the session' };
  }
  const base = transcriptsDir || projectTranscriptDir(projectRoot, env);
  return { session, ...checkAgents({ dir: path.join(base, session), mainFile: path.join(base, `${session}.jsonl`), cacheFile, ...opts }) };
}

/** Stable keys of the flagged set (agent and reasons), to report each stall once. */
export const stallKeys = (flagged) => flagged.map((f) => `${f.agentId}:${f.reasons.join(',')}`).sort();
