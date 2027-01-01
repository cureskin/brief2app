// Versioned setup migrations (ADR-036). A plugin release that changes the structure brief2app generates in a project
// ships an ordered script `migrations/NNN-<name>.mjs`; the project records the layout version it is on in
// `.brief2app/setup.json` (one runtime-neutral place), and at every session start in either runtime, at init-run and with
// `brief2app setup migrate`, the pending scripts run before any new task starts, then agent refresh (lib/core/profiles/agent-sync.mjs) and
// the runtime mirror run on the migrated layout. No LLM, no network: a migration is a deterministic, idempotent script.
//
// A migration exports `{ id, name, description, check(ctx), plan(ctx), apply(ctx, plan) }`:
// - `check` says whether this project needs it: `{ needed, reasons }`. A project that does not (a fresh one) just records the version.
// - `plan` lists the steps it would take, `{ steps: [{ op: 'write'|'remove', file, text?, guard, reason }], notes }`. `guard` is
//   the sha256 the file is expected to have now (what brief2app generated, so unedited), or null for "must not exist yet".
// - `apply` performs the plan through `ctx.applySteps(plan.steps)`, which never overwrites a file whose content is not the
//   guard (a hand edit, found with the provenance hashes): the new version goes beside it as `<file>.new`, with a warning.
// A migration with `recheck: true` is also checked at every start after it was recorded, and runs again when `check` says
// it is needed: for a layout that can come back (the opencode package plugin replacing a file-copy install, ADR-037),
// where "not needed yet" must not be recorded as "done". It never lowers the recorded version.
// The engine backs up every file a plan touches under `.brief2app/backups/<ts>/` with a manifest before `apply` (`setup
// rollback <ts>` restores it), refuses a plan that touches anything but brief2app's generated setup files (never run state,
// approvals, the ledger, secrets or the app's code), restores the backup when `apply` throws, and then blocks new tasks with
// a message to the human. Migrations run only while no run has an agent registered as running, else they are deferred.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PLUGIN_ROOT, pluginVersion } from './deps.mjs';
import { readRegistry, registryFile } from '../delivery/agents-registry.mjs';
import { atomicWrite, readJsonIfExists, sha256, writeJson } from '../../util/fsutil.mjs';
import { hosts } from '../../runtime/index.mjs';
import * as st from '../run/state.mjs';

export const MIGRATIONS_DIR = path.join(PLUGIN_ROOT, 'migrations');
const FILE = /^(\d{3})-([a-z0-9]+(?:-[a-z0-9]+)*)\.mjs$/;
const SHOWN_MS = 24 * 60 * 60 * 1000;

export const setupFile = (root) => path.join(st.b2aDir(root), 'setup.json');
export const backupsDir = (root) => path.join(st.b2aDir(root), 'backups');
const posix = (p) => p.split(path.sep).join('/');
const stamp = (now) => new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');

/** The migrations shipped in `dir`, ordered by number: `{ id, name, description, check, plan, apply }`. A malformed script is an error, never skipped. */
export async function loadMigrations(dir = MIGRATIONS_DIR) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const n of fs.readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort()) {
    const m = n.match(FILE);
    if (!m) throw new Error(`${path.join(dir, n)}: a migration file is named NNN-<name>.mjs`);
    const def = (await import(pathToFileURL(path.join(dir, n)).href)).default;
    if (def?.id !== Number(m[1]) || def?.name !== m[2] || !['check', 'plan', 'apply'].every((k) => typeof def[k] === 'function')) {
      throw new Error(`${path.join(dir, n)}: must export default { id: ${Number(m[1])}, name: "${m[2]}", check, plan, apply }`);
    }
    out.push(def);
  }
  return out;
}

/** `{ version, ... }` of the project's setup record: 0 before any migration ran or was found unneeded. */
export function readSetup(root) {
  const raw = readJsonIfExists(setupFile(root));
  return { version: 0, history: [], ...(raw ?? {}) };
}

/** Whether new migrations may run on their own: `setup.autoMigrate` of the org config, default true. */
export const autoMigrate = (config) => config?.setup?.autoMigrate !== false;

/** `[{ run, agentId, role, taskId }]`: agents any run's registry lists as running (they keep the layout they started on). */
export function runningAgents(root) {
  const out = [];
  const runs = st.runsDir(root);
  for (const run of fs.existsSync(runs) ? fs.readdirSync(runs) : []) {
    let agents;
    try { agents = readRegistry(registryFile(path.join(runs, run))).agents; } catch { continue; }
    for (const [agentId, a] of Object.entries(agents)) out.push({ run, agentId, role: a.role, taskId: a.taskId });
  }
  return out;
}

/** The generated-setup locations a migration may touch: both CLIs' agent, command and skill folders, the neutral agent folder and the install manifests. */
function allowedRoots(root, env) {
  const dirs = hosts(env).flatMap((h) => { const l = h.layout(root); return [l.agents, l.commands, l.skills]; });
  const files = hosts(env).flatMap((h) => h.setupFiles(root));
  return { dirs: [...dirs, path.join(root, '.brief2app', 'agents')], files: [...files, setupFile(root)] };
}

function assertAllowed(file, root, env) {
  const abs = path.resolve(file);
  const { dirs, files } = allowedRoots(root, env);
  const base = abs.replace(/\.new$/, '');
  const ok = files.includes(base) || dirs.some((d) => base.startsWith(`${d}${path.sep}`));
  if (!ok) throw new Error(`a migration may only touch brief2app's generated setup files, not ${posix(path.relative(root, abs))}`);
  return abs;
}

function sha(file) {
  return fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null;
}

/** The context of a migration: what it may read and the one way it writes. Warnings collect in `warnings`, steps done in `done`. */
function contextFor({ root, env, config, version, results }) {
  return {
    root, env, config, pluginVersion: version, warnings: results.warnings,
    /** Run the plan's steps: a file that is not what brief2app wrote (the guard) is never replaced; the new version goes to `<file>.new`. */
    applySteps(steps) {
      for (const s of steps) {
        const file = assertAllowed(s.file, root, env);
        const rel = posix(path.relative(root, file));
        const have = sha(file);
        if (s.op === 'remove') {
          if (have === null) continue;
          if (have !== s.guard) { results.warnings.push(`${rel} was edited by hand, so it stays`); continue; }
          fs.rmSync(file);
        } else if (s.op === 'write') {
          if (have === sha256(s.text)) continue;
          if (have !== null && have !== s.guard) {
            atomicWrite(`${file}.new`, s.text);
            results.news.push(`${file}.new`);
            results.warnings.push(`${rel} was edited by hand, so it stays: the new version is ${rel}.new, merge it by hand`);
            continue;
          }
          atomicWrite(file, s.text);
        } else throw new Error(`unknown step "${s.op}"`);
        results.done.push({ op: s.op, file: rel });
      }
    },
  };
}

function validatePlan(plan, root, env) {
  if (!plan || !Array.isArray(plan.steps)) throw new Error('plan() must return { steps: [...] }');
  for (const s of plan.steps) {
    assertAllowed(s.file, root, env);
    if (!['write', 'remove'].includes(s.op)) throw new Error(`unknown step "${s.op}"`);
    if (s.op === 'write' && typeof s.text !== 'string') throw new Error(`the write step of ${s.file} has no text`);
    if (s.guard === undefined) throw new Error(`the step of ${s.file} has no guard (the sha256 it is expected to have, or null)`);
  }
}

/** What a project is waiting for: `{ version, latest, pending: [{ id, name, reasons }], failure?, hold? }` (read only; runs each pending `check`). */
export async function status(opts) {
  const { root, env = process.env } = opts;
  const setup = readSetup(root);
  const all = opts.migrations ?? await loadMigrations();
  const latest = all.at(-1)?.id ?? 0;
  const ctx = contextFor({ root, env, config: opts.config ?? null, version: pluginVersion(), results: { warnings: [], done: [], news: [] } });
  const pending = [];
  for (const m of all.filter((x) => x.id > setup.version || x.recheck)) {
    const c = m.check(ctx);
    if (c.needed) pending.push({ id: m.id, name: m.name, description: m.description, reasons: c.reasons ?? [] });
  }
  return { version: setup.version, latest, pending, ...(setup.failure ? { failure: setup.failure } : {}), ...(setup.hold ? { hold: setup.hold } : {}), ...(setup.last ? { last: setup.last } : {}) };
}

function backupFiles(dir, root, files, entry) {
  for (const abs of files) {
    const rel = posix(path.relative(root, abs));
    const had = fs.existsSync(abs);
    if (had) {
      const dest = path.join(dir, 'files', ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(abs, dest);
    }
    entry.files.push({ file: rel, existed: had, before: sha(abs) });
  }
}

function restoreEntry(root, dir, entry, { force = true } = {}) {
  const warnings = [];
  for (const f of [...entry.files].reverse()) {
    const abs = path.join(root, ...f.file.split('/'));
    const now = sha(abs);
    const backup = path.join(dir, 'files', ...f.file.split('/'));
    if (!force && now !== f.after && now !== f.before) {
      if (f.existed) atomicWrite(`${abs}.new`, fs.readFileSync(backup));
      warnings.push(`${f.file} was edited after the migration, so it stays${f.existed ? `: the backed-up version is ${f.file}.new` : ''}`);
      continue;
    }
    if (f.existed) atomicWrite(abs, fs.readFileSync(backup));
    else fs.rmSync(abs, { force: true });
  }
  return warnings;
}

function ensureIgnored(root) {
  const gi = path.join(root, '.gitignore');
  const existing = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  if (existing.split('\n').includes('.brief2app/backups/')) return;
  fs.appendFileSync(gi, `${existing && !existing.endsWith('\n') ? '\n' : ''}# brief2app\n.brief2app/backups/\n`);
}

/**
 * Run the pending migrations. `auto` is a session start or a task gate: it stays quiet after a failure or a rollback
 * (a person runs `setup migrate`) and when `setup.autoMigrate` is off. `dryRun` plans and reports only. Returns
 * `{ status: 'up-to-date'|'migrated'|'deferred'|'failed'|'held'|'manual', from, to, migrated: [{ id, name, steps, warnings }],
 * skipped, warnings, backup?, running?, error?, plans? }`.
 */
export async function migrate(opts) {
  const { root, env = process.env, dryRun = false, auto = false, now = Date.now(), config = null, version = pluginVersion() } = opts;
  const all = opts.migrations ?? await loadMigrations();
  const setup = readSetup(root);
  const base = { from: setup.version, to: setup.version, migrated: [], skipped: [], warnings: [] };
  const results = { warnings: base.warnings, done: [], news: [] };
  const ctx = contextFor({ root, env, config, version, results });
  const pending = all.filter((m) => m.id > setup.version || (m.recheck && m.check(ctx).needed));
  if (!pending.length) {
    // nothing is left to migrate: an explicit run ends a pause after a rollback, and clears a failure that its cause (a `recheck` migration that is not needed any more) resolved
    if ((setup.hold || setup.failure) && !auto && !dryRun) writeJson(setupFile(root), Object.fromEntries(Object.entries({ ...setup, updatedAt: new Date(now).toISOString() }).filter(([k]) => k !== 'hold' && k !== 'failure')));
    return { ...base, status: 'up-to-date' };
  }
  if (auto && !dryRun) {
    if (setup.failure) return { ...base, status: 'failed', error: setup.failure.error, migration: setup.failure.migration };
    if (setup.hold) return { ...base, status: 'held' };
    if (!autoMigrate(config)) return { ...base, status: 'manual' };
  }
  if (dryRun) {
    const plans = [];
    for (const m of pending) {
      const c = m.check(ctx);
      plans.push({ id: m.id, name: m.name, needed: c.needed, reasons: c.reasons ?? [], steps: c.needed ? m.plan(ctx).steps.map(({ op, file, reason }) => ({ op, file: posix(path.relative(root, file)), reason })) : [] });
    }
    return { ...base, status: 'planned', to: pending.at(-1).id, plans, running: runningAgents(root) };
  }
  const running = runningAgents(root);
  const needed = running.length ? pending.filter((m) => m.check(ctx).needed) : [];
  if (needed.length) return { ...base, status: 'deferred', running, pending: needed.map((m) => m.name) };
  const quiet = auto && !fs.existsSync(st.b2aDir(root)); // a project that never used brief2app: no lock file, no folder
  const go = () => run({ root, env, ctx, results, pending, setup, now, version, base, quiet });
  let outcome;
  try {
    outcome = quiet ? go() : st.withProjectLock(root, go, { now });
  } catch (err) {
    if (/Another init-run is in progress/.test(err.message)) return { ...base, status: 'deferred', running: [], pending: pending.map((m) => m.name), error: err.message };
    throw err;
  }
  return outcome;
}

function run({ root, env, ctx, results, pending, setup, now, version, base, quiet }) {
  const ts = stamp(now);
  let dir = path.join(backupsDir(root), ts);
  for (let i = 2; fs.existsSync(dir); i += 1) dir = path.join(backupsDir(root), `${ts}-${i}`);
  const manifest = { version: 1, ts: path.basename(dir), plugin: version, from: setup.version, migrations: [] };
  const setupBefore = fs.existsSync(setupFile(root)) ? fs.readFileSync(setupFile(root), 'utf8') : null;
  let current = setup.version;
  const migrated = [];
  const saveManifest = () => { fs.mkdirSync(dir, { recursive: true }); writeJson(path.join(dir, 'manifest.json'), { ...manifest, to: current, setupBefore }); };
  const record = (extra = {}) => {
    if (quiet && !migrated.length && !extra.failure) return; // a project that never used brief2app gets no .brief2app folder from a session start
    const history = [...(setup.history ?? []), ...(migrated.length ? [{ from: setup.version, to: current, plugin: version, at: new Date(now).toISOString(), backup: path.basename(dir), migrations: migrated.map((m) => m.id) }] : [])];
    const last = migrated.length ? { from: setup.version, to: current, plugin: version, at: new Date(now).toISOString(), backup: path.basename(dir), migrations: migrated, warnings: base.warnings } : setup.last;
    writeJson(setupFile(root), { version: current, plugin: version, updatedAt: new Date(now).toISOString(), history, ...(last ? { last } : {}), ...extra });
  };
  for (const m of pending) {
    const entry = { id: m.id, name: m.name, files: [] };
    try {
      const c = m.check(ctx);
      if (!c.needed) { current = Math.max(current, m.id); base.skipped.push({ id: m.id, name: m.name, reason: 'nothing to migrate in this project' }); continue; }
      const plan = m.plan(ctx);
      validatePlan(plan, root, env);
      const files = [...new Set(plan.steps.map((s) => path.resolve(s.file)))];
      ensureIgnored(root);
      backupFiles(dir, root, files, entry);
      manifest.migrations.push(entry);
      saveManifest();
      results.done.length = 0;
      m.apply(ctx, plan);
      for (const f of entry.files) f.after = sha(path.join(root, ...f.file.split('/')));
      current = Math.max(current, m.id);
      migrated.push({ id: m.id, name: m.name, steps: results.done.length, warnings: base.warnings.length, ...(plan.detail ? { detail: plan.detail } : {}) });
      saveManifest();
    } catch (err) {
      if (entry.files.length) restoreEntry(root, dir, entry);
      for (const n of results.news.splice(0)) fs.rmSync(n, { force: true });
      if (manifest.migrations.includes(entry)) saveManifest();
      record({ failure: { migration: m.id, name: m.name, error: err.message, at: new Date(now).toISOString(), backup: entry.files.length ? path.basename(dir) : undefined } });
      return { ...base, status: 'failed', to: current, migrated, migration: m.id, error: err.message, ...(entry.files.length ? { backup: path.basename(dir) } : {}) };
    }
  }
  if (!migrated.length && fs.existsSync(dir) && !fs.readdirSync(dir).length) fs.rmSync(dir, { recursive: true });
  record();
  return { ...base, status: migrated.length ? 'migrated' : 'up-to-date', to: current, migrated, ...(migrated.length ? { backup: path.basename(dir) } : {}) };
}

/** Undo the migrations of one backup (`<ts>` under `.brief2app/backups`), newest first. A file edited since stays, with the backed-up version beside it as `.new`. Auto migration then pauses until `setup migrate`. */
export function rollback({ root, ts, now = Date.now() }) {
  if (!/^[\w-]+$/.test(String(ts ?? ''))) throw new Error('setup rollback needs a backup name from .brief2app/backups (setup status lists them)');
  const dir = path.join(backupsDir(root), ts);
  const manifest = readJsonIfExists(path.join(dir, 'manifest.json'));
  if (!manifest) throw new Error(`no backup ${ts} in .brief2app/backups`);
  const warnings = [];
  for (const entry of [...manifest.migrations].reverse()) warnings.push(...restoreEntry(root, dir, entry, { force: false }));
  const setup = readSetup(root);
  const restored = manifest.setupBefore ? JSON.parse(manifest.setupBefore) : { version: manifest.from, history: [] };
  writeJson(setupFile(root), { ...restored, version: manifest.from, updatedAt: new Date(now).toISOString(), history: [...(restored.history ?? []), { rolledBack: manifest.ts, from: setup.version, to: manifest.from, at: new Date(now).toISOString() }], hold: { backup: manifest.ts, at: new Date(now).toISOString() } });
  return { backup: manifest.ts, from: setup.version, to: manifest.from, warnings };
}

/**
 * Save the originals `agents refresh` is about to replace (profiles with no plugin version) the way a migration does, then
 * run `apply` (the replacing): `.brief2app/backups/adopt-<ts>/files/...` and a manifest, so `setup rollback adopt-<ts>` puts them back. Returns the folder name.
 */
export function saveAdoptBackup(root, files, { plugin, now = Date.now(), apply }) {
  const setup = readSetup(root);
  let dir = path.join(backupsDir(root), `adopt-${stamp(now)}`);
  for (let i = 2; fs.existsSync(dir); i += 1) dir = path.join(backupsDir(root), `adopt-${stamp(now)}-${i}`);
  const entry = { id: 0, name: 'adopt-legacy-profiles', files: [] };
  ensureIgnored(root);
  backupFiles(dir, root, files.map((f) => path.resolve(f)), entry);
  const manifest = { version: 1, ts: path.basename(dir), plugin, from: setup.version, to: setup.version, migrations: [entry], setupBefore: fs.existsSync(setupFile(root)) ? fs.readFileSync(setupFile(root), 'utf8') : null };
  fs.mkdirSync(dir, { recursive: true });
  writeJson(path.join(dir, 'manifest.json'), manifest);
  apply();
  for (const f of entry.files) f.after = sha(path.join(root, ...f.file.split('/')));
  writeJson(path.join(dir, 'manifest.json'), manifest);
  return path.basename(dir);
}

/** `[{ ts, from, to, migrations }]` of the backups on disk, oldest first. */
export function backups(root) {
  const dir = backupsDir(root);
  return (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []).map((ts) => ({ ts, m: readJsonIfExists(path.join(dir, ts, 'manifest.json')) })).filter((b) => b.m)
    .map(({ ts, m }) => ({ ts, from: m.from, to: m.to, migrations: m.migrations.map((x) => x.name) }));
}

/** Why new tasks must wait, or null: a failed migration, or pending ones that `setup.autoMigrate: false` or a deferral left. */
export async function blocker(opts) {
  const s = await status(opts);
  if (s.failure) return `setup migration ${String(s.failure.migration).padStart(3, '0')} (${s.failure.name}) failed: ${s.failure.error}${s.failure.backup ? `; its files were restored from .brief2app/backups/${s.failure.backup}` : ''}. Fix the cause and run "brief2app setup migrate"; new tasks start after it succeeds`;
  if (s.hold) return null;
  if (s.pending.length) {
    const names = s.pending.map((p) => p.name).join(', ');
    const running = runningAgents(opts.root);
    if (running.length) return `setup migration pending (${names}) and agents are still running (${running.map((a) => a.role).slice(0, 4).join(', ')}): new tasks wait until they return, then the migration runs`;
    return `setup migration pending (${names}): run "brief2app setup migrate" (setup.autoMigrate is ${autoMigrate(opts.config) ? 'on but it has not run yet' : 'off'}); new tasks start after it succeeds`;
  }
  return null;
}

/**
 * The gate before a new task starts (init-run, agents start): run what is pending when that is allowed, then say why
 * the task must wait, or null. Never blocks an in-flight run's agents, which keep the layout they started on.
 */
export async function gate(opts) {
  const r = await migrate({ ...opts, auto: true });
  const why = await blocker(opts);
  return { why, lines: summary(r), result: r };
}

/** The lines the session start, init-run and the PR digest show about the setup. */
export function summary(r) {
  const lines = [];
  if (r.status === 'migrated') {
    lines.push(`setup: migrated from v${r.from} to v${r.to} (${r.migrated.map((m) => m.name).join(', ')}); backup .brief2app/backups/${r.backup}, "brief2app setup rollback ${r.backup}" undoes it`);
    for (const m of r.migrated) if (m.detail) lines.push(`setup: ${m.detail}`);
    for (const w of r.warnings) lines.push(`WARN setup: ${w}`);
  } else if (r.status === 'deferred') {
    lines.push(`WARN setup: migration ${(r.pending ?? []).join(', ')} deferred: ${r.running?.length ? `agents are running (${r.running.map((a) => `${a.role} in run ${a.run}`).slice(0, 4).join(', ')}); it runs when they return` : r.error}`);
  } else if (r.status === 'failed') {
    lines.push(`WARN setup: migration ${r.migration} failed: ${r.error}; run "brief2app setup migrate" after fixing it. New tasks are blocked`);
  } else if (r.status === 'manual') {
    lines.push('WARN setup: a setup migration is pending and setup.autoMigrate is off: run "brief2app setup migrate". New tasks are blocked');
  } else if (r.status === 'held') {
    lines.push('WARN setup: auto migration is paused after a rollback: run "brief2app setup migrate" to migrate again');
  }
  return lines;
}

/** The digest lines: what is waiting, and the last migration while it is recent (a day). Never throws. */
export async function warningLines(opts) {
  try {
    const s = await status(opts);
    const lines = [];
    if (s.failure) lines.push(`WARN setup: migration ${s.failure.migration} failed (${s.failure.error}): new tasks are blocked until "brief2app setup migrate" succeeds`);
    else if (s.hold) lines.push('WARN setup: auto migration is paused after a rollback: run "brief2app setup migrate"');
    else if (s.pending.length) {
      const running = runningAgents(opts.root);
      lines.push(`WARN setup: ${s.pending.length} migration${s.pending.length === 1 ? '' : 's'} pending (${s.pending.map((p) => p.name).join(', ')})${running.length ? `: deferred, ${running.length} agent${running.length === 1 ? ' is' : 's are'} running` : `: run "brief2app setup migrate"${autoMigrate(opts.config) ? '' : ' (setup.autoMigrate is off)'}`}`);
    }
    if (s.last && (opts.now ?? Date.now()) - Date.parse(s.last.at) < SHOWN_MS) {
      lines.push(`setup: migrated from v${s.last.from} to v${s.last.to} (${s.last.migrations.map((m) => m.name).join(', ')}) at ${s.last.at}`);
      for (const m of s.last.migrations) if (m.detail) lines.push(`setup: ${m.detail}`);
      for (const w of s.last.warnings ?? []) lines.push(`WARN setup: ${w}`);
    }
    return lines;
  } catch (err) {
    return [`setup: could not check the setup version: ${err.message}`];
  }
}
