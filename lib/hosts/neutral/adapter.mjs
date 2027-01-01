// Neutral runtime adapter: what brief2app needs from any agent terminal, with nothing host-specific.
// Plain env vars (B2A_PROJECT_DIR, B2A_DATA_DIR, B2A_SESSION), profiles in <root>/.brief2app/agents, no hooks and
// no transcripts: a feature that needs a host capability answers `{ supported: false, reason }` instead of failing,
// and `agents-health` checks only the run's registry of running agents.
// Host adapters (lib/hosts/claude-code/adapter.mjs) start from this one and override what their host provides.
import path from 'node:path';
import { checkRegistry } from '../../core/delivery/agent-health.mjs';
import { DEFAULT_TIERS, resolveModel } from '../../core/budget/models.mjs';

export const ID = 'neutral';

/** The answer of a command whose feature needs a capability this runtime lacks (exit 0, not an error). */
export const unsupported = (runtimeId, capability, what) => ({
  supported: false,
  reason: `${what} needs the "${capability}" capability, which the ${runtimeId} runtime does not have (see docs/ADAPTERS.md)`,
});

/**
 * Model of a role: the org's agents.models, else agents.tiers for the profile's x-brief2app.modelTier, else the
 * profile's model field, else sonnet (lib/core/budget/models.mjs). `detail: true` returns `{ role, modelTier, model, source }`.
 */
export function modelFor(role, { profiles = {}, models = {}, tiers = {}, detail = false, accept, defaults } = {}) {
  const r = resolveModel(role, { profiles, models, tiers, accept, defaults });
  return detail ? r : r.model;
}

export function create(env = process.env) {
  return {
    id: ID,
    capabilities: new Set(),
    /** Project root: B2A_PROJECT_DIR, else the given working directory. */
    projectRoot: (cwd = process.cwd()) => path.resolve(env.B2A_PROJECT_DIR || cwd),
    /** Persistent plugin data dir (installed runtime dependencies), or undefined. */
    dataDir: () => env.B2A_DATA_DIR || undefined,
    /** Folders this runtime may have used for its plugin data besides dataDir(): none here. */
    knownDataDirs: () => [],
    /** Session that identifies the caller, or undefined when it did not say (then ownership is not checked). */
    sessionId: (explicit) => explicit ?? env.B2A_SESSION,
    /** Where generated agent profiles are written, and the first place they are read from. */
    agentProfilesDir: (root) => path.join(root, '.brief2app', 'agents'),
    /** Subagent transcripts of a session: none here. */
    transcripts: () => null,
    /** Token usage read from host transcripts: none here; ledger entries come from `budget record`. */
    usage: () => null,
    /** Stalled-agent check (`agents-health`): no transcripts here, so registered agents older than the stale period. */
    agentsHealth: (opts = {}) => ({ ...checkRegistry(opts), warning: 'no agent transcripts in the neutral runtime: only the running-agents registry is checked' }),
    /** Env vars that export and tag a spawned agent's telemetry: none here (no host telemetry; cost is the ledger). */
    telemetryEnv: () => ({}),
    /** The built-in tier to model map of this host (the Claude model names; a host with other model names has its own). */
    defaultTiers: () => DEFAULT_TIERS,
    modelFor,
    /** A profile text as this runtime's agent file: the profiles are written in one format, so unchanged here. */
    exportProfile: (text) => text,
    /** Command-line flags for a headless agent launch (model, spend cap): no headless launcher here. */
    headlessArgs: () => null,
  };
}
