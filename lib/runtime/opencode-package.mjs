// brief2app as an opencode package plugin (ADR-037): installed and updated by opencode's own plugin manager
// (`opencode plugin add github:flashsprintsolutions/brief2app#main`, `opencode plugin update`), and doing in memory what
// `brief2app opencode install` writes as files. Its `setup(ctx)` (https://opencode.ai/docs/build/plugins/server):
//   ctx.agent.transform     every profile of the catalog (the plugin's, the org's extensions.agentProfiles, the project's)
//                           as an opencode agent, built by lib/runtime/opencode-profile.mjs exactly as the install exports it
//   ctx.skill.transform     the skills, rendered with the Claude Code substitutions resolved from this plugin's root and data
//                           dir (lib/runtime/opencode-skills.mjs); the rendered folders are a cache in the data dir, because a
//                           skill's reference files are read from disk
//   ctx.command.transform   one `/brief2app-<name>` command per skill, which loads it with its arguments
//   guards and checks       the same as the pointer plugin (lib/runtime/opencode-plugin.mjs `startGuards`)
// The profiles a run generates (`<repo>-developer`, `compliance-*`) stay files in both CLIs' folders (ADR-036): opencode reads
// them itself, so they are never registered here. Nothing is written into the project except by the setup migration that
// removes an earlier file-copy install (migrations/003-opencode-package-plugin.mjs). An agent, skill or command that
// already exists (a file the person wrote or edited, or one that install left) is never registered a second time.
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from '../util/fsutil.mjs';
import { parseFrontmatter } from '../util/frontmatter.mjs';
import { read as readProvenance, strip } from '../core/profiles/agent-provenance.mjs';
import { ensureDeps } from '../deps-install.mjs';
import { runtime } from './index.mjs';
import { PACKAGE_ENV } from './opencode.mjs';
import { MANIFEST, installBase, pointerFile, removable } from './opencode-install.mjs';
import { BASE_POLICY, INSTALL_MARKER, exportProfile } from './opencode-profile.mjs';
import { loadGuards, pluginEnv, startGuards } from './opencode-plugin.mjs';
import { planSkills, skillId } from './opencode-skills.mjs';

/**
 * Not `brief2app`: the pointer plugin of a 0.38 file-copy install declares that id in a file that stays on disk, opencode loads
 * local plugin files before packages and refuses the second plugin with an id as "Duplicate plugin ID", so a package plugin
 * with the id `brief2app` never started next to it and its migration 003 never ran. With its own id both load, and the
 * migration removes the copies.
 */
export const PACKAGE_PLUGIN_ID = 'brief2app.package';
export const OPTION_KEYS = Object.freeze(['orgConfig', 'orgConfigPath', 'selfImprove']);
export const SELF_IMPROVE = Object.freeze(['off', 'local', 'on']);
const ORG_CONFIG_TIMEOUT_MS = 8_000;
const CATALOG_DEADLINE_MS = 15_000;

/**
 * The plugin options of `{ "package": "...", "options": { ... } }` in opencode.jsonc: `orgConfig` (also `orgConfigPath`, the
 * name Claude Code's option has) and `selfImprove` (`off|local|on`), the two options Claude Code's plugin has. A value that
 * cannot be used, and any other key, is reported in `warnings` and ignored: a bad option never stops the plugin.
 */
export function parseOptions(raw) {
  const warnings = [];
  const options = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  for (const key of Object.keys(options)) if (!OPTION_KEYS.includes(key)) warnings.push(`unknown plugin option "${key}" (known: orgConfig, selfImprove)`);
  const out = {};
  const org = options.orgConfig ?? options.orgConfigPath;
  if (org !== undefined) {
    if (typeof org !== 'string' || /['\n\r\0]/.test(org)) warnings.push('plugin option orgConfig must be a string without a quote or a line break: ignored');
    else if (org.trim()) out.orgConfig = org.trim();
  }
  if (options.selfImprove !== undefined) {
    if (!SELF_IMPROVE.includes(options.selfImprove)) warnings.push(`plugin option selfImprove must be one of ${SELF_IMPROVE.join(', ')}: ignored`);
    else out.selfImprove = options.selfImprove;
  }
  return { options: out, warnings };
}

/** `provider/model#variant` as opencode's model reference `{ providerID, id, variant? }`; the model id may hold slashes. */
export function modelRef(model) {
  const [name, variant] = String(model).split('#');
  const slash = name.indexOf('/');
  return { providerID: name.slice(0, slash), id: name.slice(slash + 1), ...(variant ? { variant } : {}) };
}

/** An exported opencode agent file as the `Agent.Info` fields a plugin sets (description, mode, system, model, steps, permissions: opencode's base policy first, as for a file). */
export function agentFromFile(text) {
  const { frontmatter: fm, body } = parseFrontmatter(text);
  return {
    description: fm.description, mode: fm.mode ?? 'subagent', system: body.trim(),
    ...(fm.model ? { model: modelRef(fm.model) } : {}), ...(fm.steps ? { steps: fm.steps } : {}), permissions: [...BASE_POLICY, ...(fm.permissions ?? [])],
  };
}

/**
 * Everything the plugin registers, from the profile catalog and the plugin's own folders: `{ agents, skills, commands, cache }`.
 * `agents` are `{ id, ...Agent.Info fields }` of the profiles that are not already files (one in the project's `.opencode/agents`,
 * which opencode loads itself, or a generated per-run profile); a profile already in opencode's format, in an org extension for example, is registered as it is. `skills` and `commands` come
 * from the same renderer as the install, with the rendered skill folders under `<dataDir>/skills` (`cache`: `[{ file, text }]`).
 */
export function planPackage({ pluginRoot, dataDir, directory, profiles = {}, models, tiers, orgConfigPath, selfImprove, env = process.env }) {
  const agentsDir = path.resolve(runtime({ ...env, B2A_RUNTIME: 'opencode' }).agentProfilesDir(directory));
  const agents = [];
  for (const name of Object.keys(profiles).sort()) {
    const src = profiles[name].file;
    if (path.dirname(path.resolve(src)) === agentsDir) continue;
    const text = fs.readFileSync(src, 'utf8');
    if (readProvenance(text)) continue;
    const exported = exportProfile(strip(text), { models, tiers, comments: [INSTALL_MARKER], meta: false });
    agents.push({ id: name, ...agentFromFile(exported) });
  }
  const skillsDir = path.join(dataDir, 'skills');
  const commandsDir = path.join(dataDir, 'commands');
  const files = planSkills({ pluginRoot, dataDir, skillsDir, commandsDir, orgConfigPath, selfImprove });
  const skills = files.filter((f) => f.kind === 'skill' && path.basename(f.file) === 'SKILL.md' && path.dirname(path.dirname(f.file)) === skillsDir).map((f) => {
    const { frontmatter: fm, body } = parseFrontmatter(f.text);
    const id = path.basename(path.dirname(f.file));
    return { id, name: id, description: fm.description, path: f.file, content: body.replace(/^\n+/, ''), ...(fm['disable-model-invocation'] === true ? { autoinvoke: false } : {}) };
  });
  const commands = files.filter((f) => f.kind === 'command').map((f) => {
    const { frontmatter: fm, body } = parseFrontmatter(f.text);
    return { name: path.basename(f.file, '.md'), description: fm.description, template: body.replace(/^\n+/, '').trimEnd() };
  });
  return { agents, skills, commands, cache: files.filter((f) => f.kind === 'skill').map(({ file, text }) => ({ file, text })), skillsDir };
}

/** Write the rendered skill folders into the cache: only what changed, and drop the `brief2app-*` folders of a skill that is gone. */
export function writeSkillCache({ cache, skillsDir }) {
  for (const { file, text } of cache) if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) atomicWrite(file, text);
  const wanted = new Set(cache.map((c) => path.relative(skillsDir, c.file).split(path.sep)[0]));
  for (const e of fs.existsSync(skillsDir) ? fs.readdirSync(skillsDir, { withFileTypes: true }) : []) {
    if (e.isDirectory() && e.name.startsWith(skillId('')) && !wanted.has(e.name)) fs.rmSync(path.join(skillsDir, e.name), { recursive: true, force: true });
  }
}

/**
 * The file-copy installs this project or the user has: `[{ scope, base, pointer, files }]` (`files`: the paths relative to `base` that
 * its manifest lists and that still exist). Only installs that left a manifest or the pointer file are listed.
 */
export function copiedInstalls({ directory, env = process.env }) {
  return [{ scope: 'project', base: installBase({ project: directory }) }, { scope: 'global', base: installBase({ global: true, env }) }]
    .map(({ scope, base }) => {
      const r = removable(base);
      return { scope, base, pointer: fs.existsSync(pointerFile(base)), manifest: fs.existsSync(path.join(base, MANIFEST)), files: r ? [...r.remove.map((f) => f.key), ...r.kept, ...r.held] : [] };
    })
    .filter((c) => c.pointer || c.files.length);
}

/**
 * The one line about a file-copy install next to the package plugin, or null. `now` are the installs left after the setup
 * migration ran; `deferred`: the install's pointer plugin was loaded at start, so the package plugin registers nothing this session.
 */
export function copiedWarning(now, { deferred }) {
  const where = now.map((i) => `${i.base} (${i.files.length} files${i.pointer ? ', with its plugin pointer' : ''})`).join(' and ');
  if (deferred && !now.length) return 'the file-copy install was removed by the setup migration (a backup is in .brief2app/backups); its plugin is still loaded in this session, so the package plugin registers nothing until opencode restarts';
  const orphans = now.filter((i) => i.pointer && !i.manifest);
  const orphanNote = orphans.length ? ` (${orphans.map((i) => i.base).join(' and ')} has no install manifest: "brief2app opencode uninstall" still removes a pointer plugin that is exactly the generated one, and an edited one is deleted by hand)` : '';
  if (deferred) return `the file-copy install in ${where} is still active next to the package plugin, so the package plugin registers nothing this session to avoid duplicates: the project's is removed by "brief2app setup migrate" with ${PACKAGE_ENV}=1, a user-wide one by "brief2app opencode uninstall --global"; an edited copy needs "brief2app opencode uninstall" or deleting it${orphanNote}; then restart opencode`;
  if (now.length) return `${where} still has files of the file-copy install (edited by hand): the package plugin leaves the agents, skills and commands that exist as files and registers the rest`;
  return null;
}

/** opencode's `ctx.<domain>.list()` answers `{ location, data: [...] }`. */
const asList = (value) => (Array.isArray(value) ? value : value?.data ?? []);

/** Register the plan with opencode's transforms, skipping ids that exist. Returns the counts. A failing registration is reported, never thrown. */
export async function registerAll(ctx, plan, { warn }) {
  const counts = { agents: 0, skills: 0, commands: 0 };
  const attempt = async (what, run) => {
    try { await run(); } catch (err) { warn(`could not register the ${what}: ${err.message}`); }
  };
  if (typeof ctx.agent?.transform === 'function') {
    await attempt('agents', () => ctx.agent.transform((editor) => {
      counts.agents = 0;
      for (const { id, ...fields } of plan.agents) {
        if (editor.get(id)) continue;
        editor.update(id, (agent) => { Object.assign(agent, fields); });
        counts.agents += 1;
      }
    }));
  }
  if (typeof ctx.skill?.transform === 'function') {
    await attempt('skills', () => ctx.skill.transform((editor) => {
      counts.skills = 0;
      for (const skill of plan.skills) {
        if (editor.get(skill.id)) continue;
        editor.add(skill);
        counts.skills += 1;
      }
    }));
  }
  if (typeof ctx.command?.transform === 'function') {
    await attempt('commands', async () => {
      const existing = new Set(asList(await ctx.command.list?.()).map((c) => c.name));
      await ctx.command.transform((editor) => {
        counts.commands = 0;
        for (const c of plan.commands.filter((x) => !existing.has(x.name))) {
          editor.add({
            name: c.name, description: c.description,
            execute: async ({ sessionID, prompt, delivery }) => {
              await ctx.session.prompt({ ...prompt, sessionID, text: c.template.replaceAll('$ARGUMENTS', () => prompt?.text ?? ''), delivery });
            },
          });
          counts.commands += 1;
        }
      });
    });
  }
  return counts;
}

const withTimeout = (promise, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
  promise.then(resolve, reject).finally(() => clearTimeout(timer));
});

/**
 * The org config for the plugin's process: from the caches only (as every session start), and, when an org config is configured
 * but was not loaded (not cached yet, or the offline loader fell back to the built-in defaults), one bounded attempt on the
 * network so a first start has the org's models and profile extension.
 */
export async function loadOrgConfig({ directory, env, options, loadConfigDetailed, resolveConfig, timeoutMs = ORG_CONFIG_TIMEOUT_MS, warn = () => {} }) {
  const given = { userConfigPath: options.orgConfig, userSelfImprove: options.selfImprove };
  const offline = await loadConfigDetailed({ root: directory, env, ...given });
  if (!offline.orgUnavailable) return offline.config;
  try {
    return (await withTimeout(resolveConfig({ projectRoot: directory, env, ...given }), timeoutMs)).config;
  } catch (err) {
    warn(`the org config could not be loaded, so the plugin runs without it: ${err.message.split('\n')[0]}`);
    return offline.config;
  }
}

/**
 * A `fetch` that aborts every request still running when `deadlineMs` have passed since the first call: the profile refresh
 * (one request per file, in sequence) then fails like an unreachable source and `fetchProfileDir` uses its last good snapshot.
 * The timer is a plain one, which keeps the process alive while a request is pending.
 */
export function deadlineFetch(fetchImpl, deadlineMs) {
  const controller = new AbortController();
  let timer;
  const fn = async (url, init = {}) => {
    timer ??= setTimeout(() => controller.abort(new Error(`the profile refresh took longer than ${deadlineMs} ms`)), deadlineMs);
    return fetchImpl(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal });
  };
  fn.done = () => clearTimeout(timer);
  return fn;
}

/**
 * The profile catalog of a project: the plugin's, the org extension's (refreshed into its cache within a deadline, else the cached
 * snapshot), the project's; the user's own are not included.
 */
export async function loadCatalog({ directory, config, env, discover, fetchProfileDir, warn, fetchImpl = globalThis.fetch, deadlineMs = CATALOG_DEADLINE_MS }) {
  let extensionDir;
  const ref = config?.extensions?.agentProfiles;
  if (ref) {
    const bounded = deadlineFetch(fetchImpl, deadlineMs);
    try { extensionDir = await fetchProfileDir(ref, { projectRoot: directory, env, fetchImpl: bounded }); } catch (err) { warn(`the org profile extension ${ref} is not available: ${err.message}`); } finally { bounded.done(); }
  }
  const { profiles, errors, warnings } = discover({ projectRoot: directory, extensionDir, includeUser: false, env });
  for (const e of [...errors, ...warnings]) warn(`profile catalog: ${e}`);
  return profiles;
}

async function lazyCore() {
  const [agentSync, resolve, profiles, session] = await Promise.all([import('../core/profiles/agent-sync.mjs'), import('../core/config/resolve.mjs'), import('../core/profiles/catalog.mjs'), import('../core/setup/session-start.mjs')]);
  return { agentSync, resolve, profiles, session };
}

/**
 * The package plugin opencode loads from the package's `exports` (`export default`): an id and `setup(ctx)`. `root` is the
 * brief2app folder. Everything that touches the machine or the network is injectable for tests.
 */
export function packageDefinition({ root, ensure = ensureDeps, core = lazyCore, loadGuardsImpl = loadGuards, processEnv = process.env } = {}) {
  return {
    id: PACKAGE_PLUGIN_ID,
    async setup(ctx) {
      const directory = ctx.location.directory;
      const say = (line) => process.stderr.write(`brief2app plugin: ${line}\n`);
      const { options, warnings } = parseOptions(ctx.options);
      for (const w of warnings) say(w);
      process.env.B2A_RUNTIME = 'opencode';
      process.env[PACKAGE_ENV] = '1';
      const dataDir = runtime().dataDir();
      ensure({ root, data: dataDir });
      const env = { ...pluginEnv(directory, processEnv), [PACKAGE_ENV]: '1' };
      const { agentSync, resolve, profiles: profilesMod, session } = await core();
      const config = await loadOrgConfig({ directory, env, options, loadConfigDetailed: agentSync.loadConfigDetailed, resolveConfig: resolve.resolveConfig, warn: say });
      const before = copiedInstalls({ directory, env });
      const deferred = before.some((c) => c.pointer);
      try {
        const start = await session.sessionStart({ ctx: agentSync.context({ root: directory, env, config }) });
        for (const line of start.warnings) say(line);
      } catch (err) {
        say(`could not check the generated agents: ${err.message}`);
      }
      const remaining = copiedInstalls({ directory, env });
      const note = copiedWarning(remaining, { deferred });
      if (note) say(note);
      if (deferred) return undefined;
      const stopGuards = await startGuards({ ctx, env, loadGuardsImpl });
      try {
        const profiles = await loadCatalog({ directory, config, env, discover: profilesMod.discover, fetchProfileDir: profilesMod.fetchProfileDir, warn: say });
        const plan = planPackage({
          pluginRoot: root, dataDir, directory, profiles, models: config?.agents?.models, tiers: config?.agents?.tiers,
          orgConfigPath: options.orgConfig, selfImprove: options.selfImprove, env,
        });
        writeSkillCache(plan);
        await registerAll(ctx, plan, { warn: say });
      } catch (err) {
        say(`could not register the agents, skills and commands: ${err.message}`);
      }
      return stopGuards;
    },
  };
}
