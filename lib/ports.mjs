// Per-task dev and e2e server ports, reserved in the run directory so parallel developers never share one.
import fs from 'node:fs';
import net from 'node:net';
import crypto from 'node:crypto';
import { readJsonIfExists, writeJson } from './fsutil.mjs';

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

async function withFileLock(file, fn, { lockWaitMs, lockStaleMs, now = Date.now }) {
  const lock = `${file}.lock`;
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
      if (now() >= deadline) throw new Error(`Port reservations are locked (${lock}); retry in a moment.`, { cause: err });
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

/**
 * Reserve a port for taskId in `file` (ports.json). Idempotent: a task that already holds a port gets it again.
 * Skips ports reserved by other tasks, ports in `avoid` (project defaults) and ports something already listens on.
 */
export async function reservePort(file, taskId, { avoid = [], isFree = portIsFree, now = Date.now, ...opts } = {}) {
  const cfg = { ...PORT_DEFAULTS, ...opts };
  if (!taskId) throw new Error('taskId is required');
  return withFileLock(file, async () => {
    const data = readReservations(file);
    const held = data.reservations[taskId];
    if (held) return { taskId, port: held.port, reused: true };
    const taken = new Set([...Object.values(data.reservations).map((r) => r.port), ...avoid.map(Number)]);
    const first = preferredPort(taskId, cfg);
    for (let i = 0; i < cfg.span; i++) {
      const port = cfg.base + ((first - cfg.base + i) % cfg.span);
      if (taken.has(port) || !(await isFree(port))) continue;
      data.reservations[taskId] = { port, reservedAt: new Date(now()).toISOString() };
      writeJson(file, data);
      return { taskId, port, reused: false };
    }
    throw new Error(`No free port in ${cfg.base}-${cfg.base + cfg.span - 1}`);
  }, { ...cfg, now });
}

/** Release taskId's reservation (when its PR merges or closes). Returns the released port or null. */
export async function releasePort(file, taskId, { now = Date.now, ...opts } = {}) {
  const cfg = { ...PORT_DEFAULTS, ...opts };
  return withFileLock(file, async () => {
    const data = readReservations(file);
    const held = data.reservations[taskId];
    if (!held) return null;
    delete data.reservations[taskId];
    writeJson(file, data);
    return held.port;
  }, { ...cfg, now });
}
