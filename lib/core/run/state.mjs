// Run state: paths, ids, atomic read/write, locking, checkpoints, resume.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJson, readJson, sha256File, atomicWrite } from '../../util/fsutil.mjs';
import { assertValid } from '../../util/validate.mjs';
import { pluginVersion } from '../setup/deps.mjs';
import { RUN_ID, activeRun, activeRunPath } from './active-run.mjs';

export const STAGES = ['intake', 'discovery', 'requirements', 'architecture', 'plan', 'build', 'demo', 'release', 'retro', 'done'];
export const LOCK_STALE_MS = 2 * 60 * 60 * 1000;

export const b2aDir = (projectRoot) => path.join(projectRoot, '.brief2app');
export const runsDir = (projectRoot) => path.join(b2aDir(projectRoot), 'runs');
export const runDir = (projectRoot, runId) => {
  if (!RUN_ID.test(runId)) throw new Error(`Invalid run id "${runId}"`);
  return path.join(runsDir(projectRoot), runId);
};
export const statePath = (dir) => path.join(dir, 'run-state.json');
export { activeRunPath };
export const stopPath = (projectRoot) => path.join(b2aDir(projectRoot), 'STOP');

export function newRunId(date = new Date(), rand = crypto.randomBytes(3).toString('hex')) {
  const p = (n) => String(n).padStart(2, '0');
  const d = `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}`;
  const t = `${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`;
  return `${d}-${t}-${rand}`;
}

export const REQUEST_SIZES = ['bug', 'small', 'large', 'refactor'];

/**
 * Steps before G2 for a request on an existing project, by request size (unknown until triage: large).
 * The domain compliance agents' architecture-mode review normally runs inside `architecture`; a bug fix has no
 * architecture step and a refactor may skip it, so those sizes get a `compliance-review` step that produces the
 * findings G2 requires (marked done at once when the architecture step already wrote them).
 */
function existingSteps(size = 'large', compliance = false) {
  return [
    'intake', 'triage', ...(compliance ? ['compliance'] : []), 'impact', 'requirements',
    ...(size === 'large' ? ['gate:G1'] : []), // other sizes: one combined scope and plan approval at G2
    ...(size === 'bug' ? [] : ['architecture']), // bug or production fix: architecture skipped
    ...(compliance && ['bug', 'refactor'].includes(size) ? ['compliance-review'] : []),
    'plan', 'gate:G2',
  ];
}

/** Existing-project request whose scope is approved together with the plan at G2 (no separate G1). */
export const combinedScope = (state) => state?.mode === 'existing' && (state.requestSize ?? 'large') !== 'large';

/**
 * Ordered steps for a run. Per-phase steps are expanded once plan.json exists.
 * `compliance` (questionnaire + compliance officer) runs after intake when the run has frameworks to decide.
 * `mode: existing` (an onboarded project): `triage` sets the request size, `impact` replaces discovery, and the
 * size decides whether G1 and architecture run.
 * @param {string[]} phaseIds
 * @param {{selfImprove?: string, compliance?: boolean, mode?: string, size?: string}} opts
 */
export function stepOrder(phaseIds = [], { selfImprove = 'on', compliance = false, mode = 'new', size } = {}) {
  const steps = mode === 'existing' ? existingSteps(size, compliance)
    : ['intake', ...(compliance ? ['compliance'] : []), 'discovery', 'requirements', 'gate:G1', 'architecture', 'plan', 'gate:G2'];
  for (const p of phaseIds) steps.push(`build:${p}`, `demo:${p}`, `gate:G3:${p}`);
  if (phaseIds.length) steps.push('release', 'gate:G4');
  if (phaseIds.length && selfImprove !== 'off') steps.push('retro');
  if (phaseIds.length && selfImprove === 'on') steps.push('gate:G5');
  return steps;
}

export function stageOfStep(step) {
  const [kind, gate] = step.split(':');
  if (kind !== 'gate') return { build: 'build', demo: 'demo', compliance: 'intake', triage: 'intake', impact: 'discovery', 'compliance-review': 'architecture' }[kind] || kind;
  return { G1: 'requirements', G2: 'plan', G3: 'demo', G4: 'release', G5: 'retro' }[gate];
}

/** Add brief2app's local folders to the project's .gitignore (idempotent); `createRun`, `lessons add` and the remembered org config (`--org-config`) call it, so an older project needs no migration. */
export function ensureGitignore(projectRoot) {
  const gi = path.join(projectRoot, '.gitignore');
  const wanted = ['.brief2app/lessons/', '.brief2app/runs/', '.brief2app/active-run', '.brief2app/org-config-source.json', '.brief2app/STOP'];
  const existing = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  const missing = wanted.filter((w) => !existing.split('\n').includes(w));
  if (missing.length) {
    fs.appendFileSync(gi, `${existing && !existing.endsWith('\n') ? '\n' : ''}# brief2app\n${missing.join('\n')}\n`);
  }
}

/** `activate: false` leaves the active-run marker for the caller to publish once intake is complete. */
export function createRun(projectRoot, { headless = false, now = new Date(), runId = newRunId(now), activate = true } = {}) {
  const dir = runDir(projectRoot, runId);
  if (fs.existsSync(dir)) throw new Error(`Run ${runId} already exists`);
  for (const sub of ['artifacts', 'logs']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
  ensureGitignore(projectRoot);
  const ts = now.toISOString();
  const state = {
    runId,
    pluginVersion: pluginVersion(),
    stage: 'intake',
    status: 'running',
    steps: {},
    artifacts: {},
    answers: {},
    headless,
    createdAt: ts,
    updatedAt: ts,
  };
  saveState(dir, state);
  if (activate) setActiveRun(projectRoot, runId);
  return { runId, dir, state };
}

export function loadState(dir) {
  return assertValid('run-state.schema.json', readJson(statePath(dir)), statePath(dir));
}

export function saveState(dir, state) {
  state.updatedAt = new Date().toISOString();
  assertValid('run-state.schema.json', state, 'run-state');
  writeJson(statePath(dir), state);
  return state;
}

export function setActiveRun(projectRoot, runId) {
  atomicWrite(activeRunPath(projectRoot), `${runId}\n`);
}

export function clearActiveRun(projectRoot) {
  fs.rmSync(activeRunPath(projectRoot), { force: true });
}

export const INIT_LOCK_STALE_MS = 60 * 1000;

const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

/** Abandoned: its owner pid is gone on this host, or (other host / no owner info) it is older than INIT_LOCK_STALE_MS. */
function initLockAbandoned(lock, now) {
  let held = {};
  try { held = JSON.parse(readText(lock)); } catch { /* empty or legacy lock: judge by age */ }
  if (held?.host === os.hostname() && Number.isInteger(held.pid)) {
    try {
      process.kill(held.pid, 0);
      return false;
    } catch (err) {
      return err.code === 'ESRCH';
    }
  }
  return now - fs.statSync(lock).mtimeMs >= INIT_LOCK_STALE_MS;
}

/**
 * Run `fn` while holding the project-level init lock (O_EXCL file), so the active-run check
 * and run publication cannot interleave with another init-run in the same project.
 */
export function withProjectLock(projectRoot, fn, { now = Date.now() } = {}) {
  const lock = path.join(b2aDir(projectRoot), 'init.lock');
  fs.mkdirSync(b2aDir(projectRoot), { recursive: true });
  const mine = JSON.stringify({ pid: process.pid, host: os.hostname(), id: crypto.randomUUID() });
  try {
    fs.writeFileSync(lock, mine, { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    if (!initLockAbandoned(lock, now)) throw new Error('Another init-run is in progress in this project; retry in a moment.', { cause: err });
    fs.rmSync(lock, { force: true });
    fs.writeFileSync(lock, mine, { flag: 'wx' });
  }
  try {
    return fn();
  } finally {
    if (readText(lock) === mine) fs.rmSync(lock, { force: true }); // never remove a lock another init took over
  }
}

/** The marker's run id (an invalid one too, so the caller's own run-id check names it), or null when there is none. Reads through `activeRun`, the one reader. */
export function getActiveRun(projectRoot) {
  return activeRun(projectRoot)?.runId || null;
}

export function updateStep(dir, step, status, extra = {}) {
  const state = loadState(dir);
  const prev = state.steps[step] || { attempts: 0 };
  state.steps[step] = {
    ...prev,
    status,
    attempts: status === 'running' ? (prev.attempts || 0) + 1 : prev.attempts || 0,
    updatedAt: new Date().toISOString(),
    ...extra,
  };
  if (status !== 'failed') delete state.steps[step].error;
  state.stage = stageOfStep(step);
  return saveState(dir, state);
}

/** Record an artifact's path + hash (path relative to run dir). */
export function recordArtifact(dir, name, relPath, { dependsOn = [], version } = {}) {
  const abs = path.join(dir, relPath);
  if (!fs.existsSync(abs)) throw new Error(`Artifact ${name} not found at ${abs}`);
  const state = loadState(dir);
  const prev = state.artifacts[name];
  state.artifacts[name] = {
    path: relPath,
    sha256: sha256File(abs),
    version: version ?? prev?.version ?? 1,
    dependsOn,
  };
  return saveState(dir, state);
}

/** Artifacts whose current file hash differs from the recorded hash. */
export function changedArtifacts(dir, state = loadState(dir)) {
  const changed = [];
  for (const [name, a] of Object.entries(state.artifacts)) {
    const abs = path.join(dir, a.path);
    if (!fs.existsSync(abs) || sha256File(abs) !== a.sha256) changed.push(name);
  }
  return changed;
}

/** Transitive downstream artifacts of `names` via dependsOn. */
export function downstreamOf(state, names) {
  const out = new Set();
  let frontier = [...names];
  while (frontier.length) {
    const next = [];
    for (const [n, a] of Object.entries(state.artifacts)) {
      if (!out.has(n) && (a.dependsOn || []).some((d) => frontier.includes(d))) {
        out.add(n);
        next.push(n);
      }
    }
    frontier = next;
  }
  return [...out];
}

export function nextStep(state, order) {
  return order.find((s) => !['done', 'skipped'].includes(state.steps[s]?.status)) || null;
}

// ---------- locking ----------
// The lock owner is the agent session (skills pass the host's session id as --session); CLI
// processes are short-lived, so a PID would be meaningless. `step` refreshes the
// timestamp, so "stale" means no progress for LOCK_STALE_MS.

export function sessionId(explicit) {
  return explicit || process.env.B2A_SESSION || `cli-${os.hostname()}-${process.ppid}`;
}

/**
 * Take the run lock for `session`. `runtime` (the CLI that holds the session) is recorded in the lock for the message
 * and the record only: a lock is judged by its session and age, never by the runtime, so a run started under one CLI
 * resumes under the other by the same rules (ADR-038): the same session, or a lock idle for LOCK_STALE_MS taken with
 * `forceUnlock`; a live lock of another session is refused whichever CLI holds it.
 */
export function acquireLock(dir, { session = sessionId(), forceUnlock = false, now = Date.now(), runtime } = {}) {
  const lock = path.join(dir, 'lock');
  const body = JSON.stringify({ session, host: os.hostname(), ts: now, ...(runtime ? { runtime } : {}) });
  try {
    fs.writeFileSync(lock, body, { flag: 'wx' });
    return true;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  let held;
  try {
    held = JSON.parse(fs.readFileSync(lock, 'utf8'));
  } catch {
    held = { ts: 0 };
  }
  const age = now - held.ts;
  if (held.session === session || (age > LOCK_STALE_MS && forceUnlock)) {
    fs.writeFileSync(lock, body);
    return true;
  }
  const by = held.runtime ? ` (${held.runtime}${runtime && held.runtime !== runtime ? `, this is ${runtime}` : ''})` : '';
  const hint = age > LOCK_STALE_MS
    ? ' The lock is stale; re-run with --force-unlock to take it over.'
    : ` The lock is live until ${new Date(held.ts + LOCK_STALE_MS).toISOString()} without progress: continue in that session, or resume with --force-unlock after that time.`;
  throw new Error(`Run is locked by session ${held.session}${by} on ${held.host}, last active ${new Date(held.ts).toISOString()}.${hint}`);
}

function readLock(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'lock'), 'utf8'));
  } catch {
    return null;
  }
}

function assertOwner(held, session, action, requireSession = false) {
  if (held && requireSession && !session) {
    throw new Error(`Cannot ${action}: run is locked by session ${held.session}; pass --session (or set B2A_SESSION).`);
  }
  if (held && session && held.session !== session) {
    throw new Error(`Cannot ${action}: run is locked by session ${held.session}, not ${session}. Resume the run to take it over.`);
  }
}

// ponytail: ownership is check-then-act, not atomic; fine for a single-user local CLI. Use
// rename-based compare-and-swap if concurrent sessions on one run become a real use case.

/**
 * Refresh the lock timestamp. Throws if another session holds the lock (e.g. after a takeover),
 * so a stale owner cannot keep changing run state. `session` undefined skips the check.
 */
export function heartbeat(dir, { session, now = Date.now(), requireSession = false } = {}) {
  const held = readLock(dir);
  assertOwner(held, session, 'update the run', requireSession);
  if (held && session) atomicWrite(path.join(dir, 'lock'), JSON.stringify({ ...held, ts: now }));
}

/** Remove the lock. Throws if another session holds it; `session` undefined skips the check. */
export function releaseLock(dir, { session } = {}) {
  assertOwner(readLock(dir), session, 'release the lock');
  fs.rmSync(path.join(dir, 'lock'), { force: true });
}
