// opencode runtime adapter (opencode 2.x): the one place in lib/ that knows opencode's env vars and file layout
// (test/core-neutral.test.mjs enforces this). It starts from the neutral adapter and adds what opencode provides:
// agent profiles in <root>/.opencode/agents (exported from the Claude-format profiles, lib/runtime/opencode-profile.mjs),
// guards and checks through a server plugin (lib/runtime/opencode-plugin.mjs), and `opencode run` flags for a headless
// lane. opencode shells set OPENCODE=1 and OPENCODE_SESSION_ID; the session id still reaches the CLI only as `--session`,
// because a subagent's shell has its own session id and would fail the orchestrator's lock check.
// No subagent transcripts, OTel export or Workflows: see docs/ADAPTERS.md for each one's fallback.
import os from 'node:os';
import path from 'node:path';
import * as neutral from './neutral.mjs';
import { installBase, syncInstall } from './opencode-install.mjs';
import { acceptsModel, exportProfile } from './opencode-profile.mjs';

export const ID = 'opencode';
export const CAPABILITIES = Object.freeze(['hooks']);
export { acceptsModel };

/** Running under opencode: its shells set OPENCODE=1 and OPENCODE_SESSION_ID. */
export const detected = (env = process.env) => !!(env.OPENCODE_SESSION_ID || ['1', 'true'].includes(String(env.OPENCODE)));

/** opencode's data folder is <XDG data>/opencode; the plugin's runtime dependencies and engines live in a folder inside it. */
export const defaultDataDir = (env = process.env) => path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode', 'brief2app');

/** `opencode run` flags for a headless lane: the role's `provider/model`. opencode has no spend cap flag, so none is passed. */
export function headlessArgs({ model } = {}) {
  return model && acceptsModel(model) ? ['--model', model] : [];
}

export function create(env = process.env) {
  return {
    ...neutral.create(env),
    id: ID,
    capabilities: new Set(CAPABILITIES),
    dataDir: () => env.B2A_DATA_DIR || defaultDataDir(env),
    agentProfilesDir: (root) => path.join(root, '.opencode', 'agents'),
    agentsHealth: (opts = {}) => ({ ...neutral.create(env).agentsHealth(opts), warning: 'no agent transcripts in the opencode runtime: only the running-agents registry is checked' }),
    /** Like the neutral modelFor, but only `provider/model` names count; none left means the agent inherits the session's model. */
    modelFor: (role, opts = {}) => {
      const r = neutral.modelFor(role, { ...opts, detail: true, accept: acceptsModel });
      const resolved = r.source === 'fallback' ? { ...r, model: 'inherit' } : r;
      return opts.detail ? resolved : resolved.model;
    },
    headlessArgs,
    /** A Claude-format profile text as an opencode agent file (tools to permissions, tier to provider/model). */
    exportProfile,
    /** The folders `brief2app opencode install` writes into (the project's, and opencode's own with `global`), for `agents status|refresh`. */
    installBases: (root, { global = false } = {}) => [installBase({ project: root }), ...(global ? [installBase({ global: true, env })] : [])],
    /** One install folder's files against a fresh plan (lib/runtime/opencode-install.mjs syncInstall). */
    syncInstall,
  };
}
