// Runtime-neutral registry of the run's running agents: R/artifacts/agents-running.json, written by whoever starts and
// stops agents (the orchestrator), read by the delivery manager and agents-health. Writes are atomic and locked.
import path from 'node:path';
import { readJsonIfExists, writeJson } from './fsutil.mjs';
import { withFileLock, PORT_DEFAULTS } from './ports.mjs';

export const registryFile = (runDir) => path.join(runDir, 'artifacts', 'agents-running.json');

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
    return entry;
  }, { ...LOCK, now });
}
