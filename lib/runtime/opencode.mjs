// opencode runtime adapter (opencode 2.x): the one place in lib/ that knows opencode's env vars and file layout
// (test/core-neutral.test.mjs enforces this). It starts from the neutral adapter and adds what opencode provides:
// agent profiles in <root>/.opencode/agents (exported from the Claude-format profiles, lib/runtime/opencode-profile.mjs),
// guards and checks through a server plugin (lib/runtime/opencode-plugin.mjs), and `opencode run` flags for a headless
// lane. opencode shells set OPENCODE=1 and OPENCODE_SESSION_ID; the session id still reaches the CLI only as `--session`,
// because a subagent's shell has its own session id and would fail the orchestrator's lock check.
// No subagent transcripts, OTel export or Workflows: see docs/ADAPTERS.md for each one's fallback.
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import * as neutral from './neutral.mjs';
import { sha256 } from '../fsutil.mjs';
import { MANIFEST, installBase, syncInstall } from './opencode-install.mjs';
import { fromClaude } from './opencode-mirror.mjs';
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
    knownDataDirs: () => [defaultDataDir(env)],
    agentProfilesDir: (root) => path.join(root, '.opencode', 'agents'),
    /** The project folders opencode reads agents, commands and skills from, and its instruction file (ADR-036). */
    layout: (root) => ({
      agents: path.join(root, '.opencode', 'agents'), commands: path.join(root, '.opencode', 'commands'), skills: path.join(root, '.opencode', 'skills'),
      instructions: [path.join(root, 'AGENTS.md')], personalInstructions: [],
    }),
    /** opencode reads Claude Code's skills folder itself, unless OPENCODE_DISABLE_CLAUDE_CODE or _SKILLS turns that off. */
    alsoReads: () => (['1', 'true'].includes(String(env.OPENCODE_DISABLE_CLAUDE_CODE)) || ['1', 'true'].includes(String(env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS)) ? [] : [{ host: 'claude-code', kind: 'skills' }]),
    /** A Claude Code file as opencode's (lib/runtime/opencode-mirror.mjs). */
    importFile: fromClaude,
    /** Files `brief2app opencode install` wrote under the project (its manifest lists them): the mirror leaves them alone. */
    /** The install manifest, which a setup migration may rewrite when it takes over a file the install had written. */
    setupFiles: (root) => [path.join(installBase({ project: root }), MANIFEST)],
    managedFiles: (root) => {
      const base = installBase({ project: root });
      try { return new Map(Object.entries(JSON.parse(fs.readFileSync(path.join(base, MANIFEST), 'utf8')).files ?? {}).map(([k, sha]) => [path.join(base, ...k.split('/')), sha])); } catch { return new Map(); }
    },
    /** The manifest rewritten without `files` (absolute paths), as a setup migration step, or null when it lists none of them. */
    dropFromInstall: (root, files) => {
      const file = path.join(installBase({ project: root }), MANIFEST);
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch { return null; }
      const manifest = JSON.parse(text);
      const keys = Object.keys(manifest.files ?? {}).filter((k) => files.includes(path.join(path.dirname(file), ...k.split('/'))));
      if (!keys.length) return null;
      for (const k of keys) { delete manifest.files[k]; delete manifest.provenance?.[k]; }
      return { op: 'write', file, text: `${JSON.stringify(manifest, null, 2)}\n`, guard: sha256(text), reason: 'the install no longer owns the generated profiles it had copied' };
    },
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
