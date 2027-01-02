// opencode runtime adapter (opencode 2.x): the one place in lib/ that knows opencode's env vars and file layout
// (test/core-neutral.test.mjs enforces this). It starts from the neutral adapter and adds what opencode provides:
// agent profiles in <root>/.opencode/agents (exported from the Claude-format profiles, lib/hosts/opencode/profile.mjs),
// guards and checks through a server plugin (lib/hosts/opencode/plugin.mjs), and `opencode run` flags for a headless
// lane. opencode shells set OPENCODE=1 and OPENCODE_SESSION_ID; the session id still reaches the CLI only as `--session`,
// because a subagent's shell has its own session id and would fail the orchestrator's lock check.
// No subagent transcripts, OTel export or Workflows: see docs/ADAPTERS.md for each one's fallback.
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import * as neutral from '../neutral/adapter.mjs';
import { sha256 } from '../../util/fsutil.mjs';
import { LEGACY_PLUGIN_ID, MANIFEST, POINTER_KEY, installBase, manifestWithout, ownedPath, pointerFile, pointerPluginId, pruneEmptyDirs, removable, settledManifest, syncInstall, uninstall } from './install.mjs';
import { companionsInstalled } from './config.mjs';
import { shArg } from '../../util/shell-quote.mjs';
import { fromClaude } from './mirror.mjs';
import { acceptsModel, exportProfile } from './profile.mjs';

export const ID = 'opencode';
export const CAPABILITIES = Object.freeze(['hooks']);
/** Set to 1 in the process of opencode's package plugin (opencode/server.js), and by a person who runs `setup migrate` for a project that uses it. */
export const PACKAGE_ENV = 'B2A_OPENCODE_PACKAGE';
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
    /** A Claude Code file as opencode's (lib/hosts/opencode/mirror.mjs). */
    importFile: fromClaude,
    /** Files `brief2app opencode install` wrote under the project (its manifest lists them): the mirror leaves them alone. */
    /** The install manifest, which a setup migration may rewrite when it takes over a file the install had written. */
    setupFiles: (root) => [path.join(installBase({ project: root }), MANIFEST), pointerFile(installBase({ project: root }))],
    /** The package plugin (ADR-037) is what runs here: its process, or `B2A_OPENCODE_PACKAGE=1`. */
    packageActive: () => ['1', 'true'].includes(String(env[PACKAGE_ENV])),
    /**
     * A setup migration that drops the project's file-copy install (the package plugin provides all of it): `steps` remove the
     * files that still have the content the install wrote, and one `placeholder` step for the manifest, which the migration engine
     * needs to back it up and check it but must not apply (`finish()` returns the real manifest step, computed once the removals
     * have run: an entry stays when its file does). `kept` are the files edited by hand and `held` the unedited ones of a skill
     * folder with an edited file; both stay. `cleanup()` removes the folders the removal left empty. Null when the package plugin
     * is not active or the project has no install.
     */
    copiedInstallRemoval: (root) => {
      if (!['1', 'true'].includes(String(env[PACKAGE_ENV]))) return null;
      const base = installBase({ project: root });
      const r = removable(base);
      if (!r) return null;
      const steps = r.remove.map((f) => ({ op: 'remove', file: f.file, guard: f.guard, reason: `${f.key} is provided by the package plugin` }));
      const file = path.join(base, MANIFEST);
      const guard = sha256(fs.readFileSync(file, 'utf8'));
      const settle = (text) => (text === null ? { op: 'remove', file, guard, reason: 'the file-copy install is gone' } : { op: 'write', file, text, guard, reason: 'the install no longer owns the files removed' });
      if (steps.length) steps.push({ ...settle(manifestWithout(r.manifest, r.remove.map((f) => f.key))), placeholder: true });
      const rel = (k) => path.posix.join('.opencode', k);
      return {
        steps, kept: r.kept.map(rel), held: r.held.map(rel), cleanup: () => pruneEmptyDirs(base),
        finish: () => { const now = settledManifest(base); return now ? [settle(now.text)] : []; },
      };
    },
    /** Which companion plugins (ADR-031) opencode is configured with, from the `plugins` lists of its config files and its plugin files. */
    companionsInstalled: ({ directory } = {}) => companionsInstalled({ directory, env }),
    /**
     * The project's file-copy install as `setup status` shows it, or null when there is none: whether its pointer plugin is there,
     * whether the install manifest is, the plugin id that pointer declares, and `clash` when that id is the one an older package plugin
     * also has (opencode loads the pointer first and refuses the package plugin as a duplicate, so the package plugin never starts).
     * `fix` is the command that removes the pointer, given only when `brief2app opencode uninstall` really would (a manifest that lists it
     * unedited, or no manifest and a pointer that is exactly the generated one); otherwise `manual` says which file to delete by hand.
     */
    installStatus: (root) => {
      const base = installBase({ project: root });
      const pointer = fs.existsSync(pointerFile(base));
      const manifest = fs.existsSync(path.join(base, MANIFEST));
      const files = removable(base);
      if (!pointer && !files) return null;
      const pluginId = pointer ? pointerPluginId(base) : null;
      const clash = pluginId === LEGACY_PLUGIN_ID;
      const command = `brief2app opencode uninstall --project ${shArg(root)}`;
      const removes = pointer && uninstall(base, { dryRun: true }).removed.includes(POINTER_KEY);
      const why = manifest ? 'it was edited' : `the install manifest (${MANIFEST}) is gone and the file is not exactly what brief2app generates`;
      const how = removes ? { fix: command } : { manual: `delete ${pointerFile(base)} by hand (${why}, so the uninstall keeps it), then restart opencode` };
      const advice = removes ? ', or run the fix command and restart opencode' : `: ${how.manual}`;
      const own = manifest ? ', which removes this install itself' : ', which needs the install manifest and cannot remove it without';
      return {
        base, pointer, manifest, pluginId, files: files ? files.remove.length + files.kept.length + files.held.length : 0, clash,
        ...(clash ? { ...how, note: `the pointer plugin has the id "${LEGACY_PLUGIN_ID}", the same as an older package plugin: opencode refuses the package plugin as "Duplicate plugin ID". Update the package (opencode plugin update brief2app) so it gets its own id${own}${advice}` } : {}),
        ...(!clash && pointer && !manifest ? { ...how, note: `the pointer plugin is there but the install manifest (${MANIFEST}) is gone: the package plugin registers nothing next to the pointer, and the migration cannot tell which agents, skills and commands the install copied, so it removes none of them${advice}. Delete those copies by hand if you no longer want them` } : {}),
      };
    },
    managedFiles: (root) => {
      const base = installBase({ project: root });
      try { return new Map(Object.entries(JSON.parse(fs.readFileSync(path.join(base, MANIFEST), 'utf8')).files ?? {}).map(([k, sha]) => [ownedPath(base, k), sha]).filter(([file]) => file)); } catch { return new Map(); }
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
    defaultTiers: () => ({}),
    modelFor: (role, opts = {}) => {
      const r = neutral.modelFor(role, { ...opts, detail: true, accept: acceptsModel, defaults: {} });
      const resolved = r.source === 'fallback' ? { ...r, model: 'inherit' } : r;
      return opts.detail ? resolved : resolved.model;
    },
    headlessArgs,
    /** A Claude-format profile text as an opencode agent file (tools to permissions, tier to provider/model). */
    exportProfile,
    /** The folders `brief2app opencode install` writes into (the project's, and opencode's own with `global`), for `agents status|refresh`. */
    installBases: (root, { global = false } = {}) => [installBase({ project: root }), ...(global ? [installBase({ global: true, env })] : [])],
    /** One install folder's files against a fresh plan (lib/hosts/opencode/install.mjs syncInstall). */
    syncInstall,
  };
}
