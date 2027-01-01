// Claude Code transcripts (part of the Claude adapter, see docs/ADAPTERS.md): where Claude Code keeps a
// session's transcripts (<claude config>/projects/<project>/<session>.jsonl and
// <session>/subagents/agent-*.jsonl) and how their JSON lines are read. Two readers use them:
// - stall detection for the continuous delivery flow (`agents-health`, `watch-prs`), which flags agents that
//   look stuck so the orchestrator spends model tokens only when something is wrong. It never reads tool output
//   files, never prints transcript text beyond a short command preview;
// - the budget hook, which sums assistant token usage into the ledger.
// Other runtimes have no such transcripts: the neutral adapter reports these features as unsupported.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import { HEALTH_DEFAULTS, isPollingLoop, registryFlags } from '../../core/delivery/agent-health.mjs';
import { readRegistry } from '../../core/delivery/agents-registry.mjs';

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


const FIELDS = [
  ['inputTokens', 'input_tokens'],
  ['outputTokens', 'output_tokens'],
  ['cacheReadTokens', 'cache_read_input_tokens'],
  ['cacheWriteTokens', 'cache_creation_input_tokens'],
];

/**
 * Sum assistant usage from a Claude Code transcript (JSONL) not yet counted in `seen`.
 * `seen` maps message id -> usage already counted ({inputTokens,...}; null = counted, amount
 * unknown, from the legacy id-list format); a Set of ids is accepted as all-legacy.
 * Streaming repeats a message id with growing usage: take the per-field max per id and count
 * only the increase over `seen`.
 * @returns {{byModel: object, seenByModel: object, ids: string[]}} seenByModel[model][id] is the
 *   new usage to store in `seen` once that model's ledger entry is written.
 */
export function usageFromTranscript(text, seen = {}) {
  if (seen instanceof Set) seen = Object.fromEntries([...seen].map((id) => [id, null]));
  const latest = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const m = e.message;
    if (!m?.usage || !m.id || seen[m.id] === null) continue;
    const cur = latest.get(m.id) || { model: m.model || 'unknown', usage: Object.fromEntries(FIELDS.map(([k]) => [k, 0])) };
    for (const [k, src] of FIELDS) cur.usage[k] = Math.max(cur.usage[k], m.usage[src] || 0);
    latest.set(m.id, cur);
  }
  const byModel = {};
  const seenByModel = {};
  const ids = [];
  for (const [id, { model, usage }] of latest) {
    const prior = seen[id] || {};
    const delta = FIELDS.map(([k]) => [k, Math.max(0, usage[k] - (prior[k] || 0))]);
    if (delta.every(([, v]) => !v)) continue;
    ids.push(id);
    const t = (byModel[model] ||= Object.fromEntries(FIELDS.map(([k]) => [k, 0])));
    for (const [k, v] of delta) t[k] += v;
    // Never lower a stored value: a partial record must not re-open already-counted tokens.
    (seenByModel[model] ||= {})[id] = Object.fromEntries(FIELDS.map(([k]) => [k, Math.max(usage[k], prior[k] || 0)]));
  }
  return { byModel, seenByModel, ids };
}
