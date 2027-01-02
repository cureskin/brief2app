// Per-task dev and e2e server ports, reserved in the run directory so parallel developers never share one.
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import path from 'node:path';
import { readJsonIfExists, writeJson } from '../../util/fsutil.mjs';

export const PORT_DEFAULTS = Object.freeze({ base: 4300, span: 1000, lockWaitMs: 5000, lockStaleMs: 30000 });

/** Stable first choice for a task: base + (sha256(taskId) mod span). */
export function preferredPort(taskId, { base = PORT_DEFAULTS.base, span = PORT_DEFAULTS.span } = {}) {
  return base + (crypto.createHash('sha256').update(String(taskId)).digest().readUInt32BE(0) % span);
}

/** True when nothing on this machine listens on the port. */
export function portIsFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run fn while holding `<file>.lock` (created exclusively; a lock older than lockStaleMs is taken over). */
export async function withFileLock(file, fn, { lockWaitMs, lockStaleMs, now = Date.now }) {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mine = crypto.randomUUID();
  const deadline = now() + lockWaitMs;
  for (;;) {
    try {
      fs.writeFileSync(lock, mine, { flag: 'wx' });
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let age;
      try { age = now() - fs.statSync(lock).mtimeMs; } catch { continue; }
      if (age >= lockStaleMs) { fs.rmSync(lock, { force: true }); continue; }
      if (now() >= deadline) throw new Error(`${path.basename(file)} is locked (${lock}); retry in a moment.`, { cause: err });
      await sleep(50);
    }
  }
  try {
    return await fn();
  } finally {
    try { if (fs.readFileSync(lock, 'utf8') === mine) fs.rmSync(lock, { force: true }); } catch { /* already gone */ }
  }
}

/**
 * Read ports.json as `{ reservations: { taskId: { port, reservedAt? } } }`.
 * Also accepts the flat form a run may keep by hand (`{ "T1.a": 4951 }` or `{ "T1.a": { "port": 4951 } }`),
 * so a hand-kept file never breaks the CLI; the next write stores it in the canonical form, keeping every entry.
 */
export function readReservations(file) {
  const raw = readJsonIfExists(file);
  if (raw == null) return { reservations: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${file} must be a JSON object of port reservations.`);
  if (raw.reservations && typeof raw.reservations === 'object' && !Array.isArray(raw.reservations)) return raw;
  const reservations = {};
  for (const [taskId, value] of Object.entries(raw)) {
    const port = typeof value === 'number' ? value : value?.port;
    if (!Number.isInteger(port)) throw new Error(`${file}: "${taskId}" has no port number; expected { "reservations": { "<task>": { "port": <n> } } } or { "<task>": <n> }.`);
    reservations[taskId] = typeof value === 'object' ? { ...value, port } : { port };
  }
  return { reservations };
}

const LABEL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;

function checkTaskId(taskId) {
  if (!taskId) throw new Error('taskId is required');
  if (String(taskId).includes('#')) throw new Error(`taskId "${taskId}" must not contain "#" (ports.json keys use <task-id>#<label>)`);
}

/** Pick a free port for `key`, skipping `taken` (mutated: the picked port is added). */
async function pickPort(key, taken, cfg, isFree) {
  const first = preferredPort(key, cfg);
  for (let i = 0; i < cfg.span; i++) {
    const port = cfg.base + ((first - cfg.base + i) % cfg.span);
    if (taken.has(port) || !(await isFree(port))) continue;
    taken.add(port);
    return port;
  }
  throw new Error(`No free port in ${cfg.base}-${cfg.base + cfg.span - 1}`);
}

/**
 * Reserve a port for taskId in `file` (ports.json). Idempotent: a task that already holds a port gets it again.
 * Skips ports reserved by other tasks, ports in `avoid` (project defaults) and ports something already listens on.
 */
export async function reservePort(file, taskId, { avoid = [], isFree = portIsFree, now = Date.now, ...opts } = {}) {
  const cfg = { ...PORT_DEFAULTS, ...opts };
  checkTaskId(taskId);
  return withFileLock(file, async () => {
    const data = readReservations(file);
    const held = data.reservations[taskId];
    if (held) return { taskId, port: held.port, reused: true };
    const taken = new Set([...Object.values(data.reservations).map((r) => r.port), ...avoid.map(Number)]);
    const port = await pickPort(taskId, taken, cfg, isFree);
    data.reservations[taskId] = { port, reservedAt: new Date(now()).toISOString() };
    writeJson(file, data);
    return { taskId, port, reused: false };
  }, { ...cfg, now });
}

/**
 * Reserve one port per label for taskId (an API, a UI and an e2e server), stored as `<task-id>#<label>` keys.
 * Idempotent per label: a label already held keeps its port and a new label gets a fresh one, all under one lock.
 * Returns `{ taskId, ports: { <label>: <port> }, reused: [<labels already held>] }`.
 */
export async function reservePorts(file, taskId, labels, { avoid = [], isFree = portIsFree, now = Date.now, ...opts } = {}) {
  const cfg = { ...PORT_DEFAULTS, ...opts };
  checkTaskId(taskId);
  const names = [...new Set(labels)];
  if (!names.length) throw new Error('at least one port label is required');
  for (const n of names) if (!LABEL.test(n)) throw new Error(`port label "${n}" must be 1-40 letters, digits, ".", "_" or "-"`);
  return withFileLock(file, async () => {
    const data = readReservations(file);
    const taken = new Set([...Object.values(data.reservations).map((r) => r.port), ...avoid.map(Number)]);
    const ports = {};
    const reused = [];
    let changed = false;
    for (const label of names) {
      const key = `${taskId}#${label}`;
      const held = data.reservations[key];
      if (held) { ports[label] = held.port; reused.push(label); continue; }
      ports[label] = await pickPort(key, taken, cfg, isFree);
      data.reservations[key] = { port: ports[label], reservedAt: new Date(now()).toISOString() };
      changed = true;
    }
    if (changed) writeJson(file, data);
    return { taskId, ports, reused };
  }, { ...cfg, now });
}

/**
 * Release every reservation of taskId (when its PR merges or closes): the unlabelled one and each `<task-id>#<label>`.
 * Returns `{ port: <unlabelled port or null>, ports: { <label>: <port> } }`.
 */
export async function releaseTask(file, taskId, { now = Date.now, ...opts } = {}) {
  const cfg = { ...PORT_DEFAULTS, ...opts };
  return withFileLock(file, async () => {
    const data = readReservations(file);
    const prefix = `${taskId}#`;
    const released = { port: data.reservations[taskId]?.port ?? null, ports: {} };
    for (const key of Object.keys(data.reservations)) {
      if (key.startsWith(prefix)) released.ports[key.slice(prefix.length)] = data.reservations[key].port;
      if (key === taskId || key.startsWith(prefix)) delete data.reservations[key];
    }
    if (released.port !== null || Object.keys(released.ports).length) writeJson(file, data);
    return released;
  }, { ...cfg, now });
}

/** Release taskId's reservations; returns the unlabelled port or null (labelled ports are released too). */
export async function releasePort(file, taskId, opts = {}) {
  return (await releaseTask(file, taskId, opts)).port;
}
