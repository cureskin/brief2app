// Runtime adapter layer: the core (state, gates, budgets from the ledger, ports, compliance, impact) stays
// agent-neutral, and host specifics sit behind one adapter per runtime. detect() picks the adapter, runtime()
// returns it. See docs/ADAPTERS.md for what each adapter provides and the neutral fallbacks.
import os from 'node:os';
import path from 'node:path';
import * as claude from './claude-code/adapter.mjs';
import { fromOpencode } from './claude-code/mirror.mjs';
import * as neutral from './neutral/adapter.mjs';
import * as opencode from './opencode/adapter.mjs';
import * as opencodeProfile from './opencode/profile.mjs';

export const RUNTIMES = Object.freeze({ [claude.ID]: claude.create, [neutral.ID]: neutral.create, [opencode.ID]: opencode.create });
const ALIASES = { claude: claude.ID };

/**
 * 'claude-code' | 'opencode' | 'neutral'. B2A_RUNTIME wins; otherwise claude-code when Claude Code's env is present,
 * else opencode when opencode's is. A shell that has both (one agent started inside the other's terminal) is ambiguous
 * and stays claude-code, so existing Claude Code users see no change: set B2A_RUNTIME=opencode there.
 */
export function detect(env = process.env) {
  const forced = String(env.B2A_RUNTIME ?? '').trim();
  if (forced) {
    const id = ALIASES[forced] ?? forced;
    if (!Object.hasOwn(RUNTIMES, id)) throw new Error(`B2A_RUNTIME must be one of ${Object.keys(RUNTIMES).join(', ')}, got "${forced}"`);
    return id;
  }
  if (claude.detected(env)) return claude.ID;
  return opencode.detected(env) ? opencode.ID : neutral.ID;
}

/** The adapter for this process: { id, capabilities, projectRoot, dataDir, sessionId, agentProfilesDir, ... }. */
export const runtime = (env = process.env) => RUNTIMES[detect(env)](env);

/**
 * The one folder both CLIs use for what belongs to no CLI: the code-graph engines and their indexes (ADR-038).
 * B2A_SHARED_DIR, else B2A_DATA_DIR (an explicit data dir pins everything there), else ~/.brief2app.
 */
export const sharedDataDir = (env = process.env) => env.B2A_SHARED_DIR || env.B2A_DATA_DIR || path.join(os.homedir(), '.brief2app');

/**
 * Plugin data folders to look in, the active runtime's first, then the shared folder, then the folders every runtime
 * may have used (the Claude Code plugin data folder, opencode's brief2app folder): an engine, the runtime
 * dependencies or the SCF catalogue installed under one CLI are found under the other with no new install. A pinned
 * data folder (B2A_DATA_DIR) is the only one searched besides the active runtime's own and the shared one.
 */
export function dataDirs(env = process.env) {
  const own = runtime(env).dataDir();
  const known = env.B2A_DATA_DIR ? [] : Object.values(RUNTIMES).flatMap((create) => create(env).knownDataDirs?.() ?? []);
  return [...new Set([own, sharedDataDir(env), ...known].filter(Boolean))];
}

/**
 * Profile directories under `base` (a project root, home or managed dir) to read from: the active runtime's first,
 * then every other runtime's, so profiles written under one runtime are still found when the CLI runs under
 * another (for example a headless gate check in a plain terminal). Writes go only to the active runtime's dir.
 */
export function agentProfileDirs(base, env = process.env) {
  const active = detect(env);
  const ids = [active, ...Object.keys(RUNTIMES).filter((id) => id !== active)];
  return [...new Set(ids.map((id) => RUNTIMES[id](env).agentProfilesDir(base)))];
}

/**
 * Every runtime's profile folder under `base`, the active runtime's first: `{ id, dir, exportProfile }` (the export turns a
 * profile text into that runtime's format). Used to keep generated profiles current in each folder that is in use.
 */
export function profileTargets(base, env = process.env) {
  const active = detect(env);
  const ids = [active, ...Object.keys(RUNTIMES).filter((id) => id !== active)];
  const seen = new Set();
  return ids.map((id) => ({ id, rt: RUNTIMES[id](env) })).map(({ id, rt }) => ({ id, dir: rt.agentProfilesDir(base), exportProfile: rt.exportProfile }))
    .filter((t) => !seen.has(t.dir) && seen.add(t.dir));
}

/** The two CLIs that share a project folder (ADR-036): their layouts, mirror converters and what each reads of the other. */
export const hosts = (env = process.env) => [Object.assign(claude.create(env), { importFile: fromOpencode }), opencode.create(env)];

/**
 * Where a generated profile is written under `base`: the Claude Code and opencode folders, whichever runtime is active
 * (one project folder serves both CLIs, ADR-036), and the neutral folder only when that is the active runtime. Each target
 * is `{ id, dir, exportProfile }`; `active` defaults to the detected runtime.
 */
export function writeTargets(base, env = process.env, active = detect(env)) {
  const ids = [...new Set([active, claude.ID, opencode.ID])];
  return ids.map((id) => ({ id, rt: RUNTIMES[id](env) })).map(({ id, rt }) => ({ id, dir: rt.agentProfilesDir(base), exportProfile: rt.exportProfile }));
}

/**
 * The format of a profile written for a runtime other than Claude Code, when its frontmatter is one:
 * `{ id, check(fm, file) -> errors }`, else null (the frontmatter is Claude Code's native format).
 */
export function foreignProfileFormat(fm) {
  return opencodeProfile.matches(fm) ? { id: opencode.ID, check: opencodeProfile.check } : null;
}
