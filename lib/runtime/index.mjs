// Runtime adapter layer: the core (state, gates, budgets from the ledger, ports, compliance, impact) stays
// agent-neutral, and host specifics sit behind one adapter per runtime. detect() picks the adapter, runtime()
// returns it. See docs/ADAPTERS.md for what each adapter provides and the neutral fallbacks.
import * as claude from './claude.mjs';
import * as neutral from './neutral.mjs';

export const RUNTIMES = Object.freeze({ [claude.ID]: claude.create, [neutral.ID]: neutral.create });
const ALIASES = { claude: claude.ID };

/** 'claude-code' | 'neutral'. B2A_RUNTIME wins; otherwise claude-code when Claude Code's env is present. */
export function detect(env = process.env) {
  const forced = String(env.B2A_RUNTIME ?? '').trim();
  if (forced) {
    const id = ALIASES[forced] ?? forced;
    if (!Object.hasOwn(RUNTIMES, id)) throw new Error(`B2A_RUNTIME must be one of ${Object.keys(RUNTIMES).join(', ')}, got "${forced}"`);
    return id;
  }
  return claude.detected(env) ? claude.ID : neutral.ID;
}

/** The adapter for this process: { id, capabilities, projectRoot, dataDir, sessionId, agentProfilesDir, ... }. */
export const runtime = (env = process.env) => RUNTIMES[detect(env)](env);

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
