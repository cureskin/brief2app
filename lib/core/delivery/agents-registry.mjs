// Runtime-neutral registry of the run's running agents: R/artifacts/agents-running.json, written by whoever starts and
// stops agents (the orchestrator), read by the delivery manager and agents-health. Writes are atomic and locked.
// Every start and stop is also appended to R/artifacts/agents-log.jsonl, the run's history of agent runs, so cost
// can be attributed to a task after the agent has left the registry (ADR-026).
import fs from 'node:fs';
import path from 'node:path';
import { appendJsonl, readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import { withFileLock, PORT_DEFAULTS } from './ports.mjs';

export const registryFile = (runDir) => path.join(runDir, 'artifacts', 'agents-running.json');
/** History next to a registry file: one `{ event: start|stop, agentId, taskId, role, lane, phase, at }` line each. */
export const historyFile = (file) => path.join(path.dirname(file), 'agents-log.jsonl');

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;
const LOCK = { lockWaitMs: PORT_DEFAULTS.lockWaitMs, lockStaleMs: PORT_DEFAULTS.lockStaleMs };

/** `{ agents: { <agentId>: { taskId, lane, role, phase, startedAt, worktree } } }`; an absent file is an empty registry. */
export function readRegistry(file) {
  const raw = readJsonIfExists(file);
  if (raw == null) return { agents: {} };
  if (typeof raw !== 'object' || Array.isArray(raw) || typeof raw.agents !== 'object' || raw.agents === null || Array.isArray(raw.agents)) {
    throw new Error(`${file} must be a JSON object { "agents": { "<agentId>": { ... } } }.`);
  }
  return raw;
}

function checkId(name, value) {
  if (!ID.test(String(value ?? ''))) throw new Error(`${name} "${value ?? ''}" must be 1-128 letters, digits, ".", "_", ":", "@" or "-"`);
}

/** Add or replace the entry of a started agent. Returns the stored entry. */
export async function startAgent(file, { agentId, taskId, role, lane = null, phase = null, worktree = null }, { now = Date.now } = {}) {
  checkId('agentId', agentId);
  checkId('taskId', taskId);
  checkId('role', role);
  return withFileLock(file, async () => {
    const data = readRegistry(file);
    const entry = { taskId, lane, role, phase, startedAt: new Date(now()).toISOString(), worktree: worktree ? path.resolve(worktree) : null };
    data.agents[agentId] = entry;
    writeJson(file, data);
    appendJsonl(historyFile(file), { event: 'start', agentId, taskId, role, lane, phase, at: entry.startedAt });
    return entry;
  }, { ...LOCK, now });
}

/** Remove a stopped or returned agent. Returns the removed entry, or null when it was not registered. */
export async function stopAgent(file, agentId, { now = Date.now } = {}) {
  checkId('agentId', agentId);
  return withFileLock(file, async () => {
    const data = readRegistry(file);
    const entry = data.agents[agentId];
    if (!entry) return null;
    delete data.agents[agentId];
    writeJson(file, data);
    appendJsonl(historyFile(file), { event: 'stop', agentId, taskId: entry.taskId, role: entry.role, lane: entry.lane, phase: entry.phase, at: new Date(now()).toISOString() });
    return entry;
  }, { ...LOCK, now });
}

/** Start events of the history, oldest first (an absent file is no history; an unreadable line is skipped). */
export function agentRuns(file) {
  let text;
  try { text = fs.readFileSync(historyFile(file), 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line);
      if (e?.event === 'start' && typeof e.agentId === 'string') out.push(e);
    } catch { /* a torn line from a crash: skip it */ }
  }
  return out;
}

/**
 * `{ taskId, role, phase, lane }` of an agent id: the registry entry while it runs, else its latest start in the
 * history, else null. The cost sources and `cost report` use it to tag spend with the task.
 */
export function agentTask(file, agentId, { registry = readRegistry(file), runs = agentRuns(file) } = {}) {
  if (!agentId) return null;
  const pick = (e) => ({ taskId: e.taskId ?? null, role: e.role ?? null, phase: e.phase ?? null, lane: e.lane ?? null });
  if (registry.agents[agentId]) return pick(registry.agents[agentId]);
  const last = runs.findLast((e) => e.agentId === agentId);
  return last ? pick(last) : null;
}
