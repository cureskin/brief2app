// `brief2app opencode install`: write what opencode needs to run brief2app into one opencode folder, the project's
// `.opencode/` (default) or the user's opencode config folder (`--global`, the only way this touches it):
//   agents/<role>.md          every profile of the catalog (plugin, org, project, user) exported to opencode's format
//   skills/brief2app-<name>/  the skills with Claude Code's substitutions resolved (lib/hosts/opencode/skills.mjs)
//   commands/brief2app-<name>.md  one slash command per skill, which loads it with its arguments
//   plugins/brief2app.js      a one-line pointer to opencode/plugin.mjs in this plugin folder (guards and checks)
// Idempotent: a manifest (brief2app-install.json) holds the sha256 of each file written, so a re-run rewrites a file only
// when its content changed, keeps one that was edited by hand, and removes the files of a skill or role that is gone.
// Nothing here reads or writes a credential.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWrite, readJsonIfExists, sha256 } from '../../util/fsutil.mjs';
import { changedSources, hash, read as readProvenance, strip } from '../../core/profiles/agent-provenance.mjs';
import { INSTALL_MARKER, exportProfile } from './profile.mjs';
import { planSkills } from './skills.mjs';

export const MANIFEST = 'brief2app-install.json';

/** The pointer plugin file of an install, which opencode loads from `plugins/`. */
export const pointerFile = (base) => path.join(base, 'plugins', 'brief2app.js');

/** The plugin id installs before 0.39 declare (fixed on disk); opencode refused a package plugin with that id next to the pointer. */
export const LEGACY_PLUGIN_ID = 'brief2app';
const PLUGIN_SOURCES = [['lib', 'hosts', 'opencode', 'plugin.mjs'], ['lib', 'runtime', 'opencode-plugin.mjs']];

/**
 * The plugin id the pointer file's target declares (its `lib/hosts/opencode/plugin.mjs` `PLUGIN_ID`; a 0.42 install and older keep it in `lib/runtime/opencode-plugin.mjs`), or null when there is no
 * pointer, its target is gone or the id cannot be read. A 0.38 install's target declares `brief2app`, which is fixed on disk.
 */
export function pointerPluginId(base) {
  try {
    const target = /from\s+(["'])(file:.+?)\1/.exec(fs.readFileSync(pointerFile(base), 'utf8'))?.[2];
    if (!target) return null;
    const root = path.join(path.dirname(fileURLToPath(target)), '..');
    const source = PLUGIN_SOURCES.map((parts) => path.join(root, ...parts)).map((f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } }).find((text) => text !== null);
    if (!source) return null;
    return /export const PLUGIN_ID = '([^']+)'/.exec(source)?.[1] ?? null;
  } catch { return null; }
}

/** The folder to install into: `<project>/.opencode`, or opencode's global config folder (XDG, else ~/.config/opencode). */
export function installBase({ project, global = false, env = process.env, home = os.homedir() } = {}) {
  if (global) return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
  return path.join(path.resolve(project ?? process.cwd()), '.opencode');
}

/** The folders an install writes into: a manifest entry anywhere else is not the install's and is never read, removed or pruned. */
export const OWNED_DIRS = Object.freeze(['agents', 'commands', 'plugins', 'skills']);

/** True for a manifest key that names a file inside one of the install's own folders (no `..`, no absolute path). */
export function ownedKey(key) {
  const parts = String(key).split('/');
  return parts.length > 1 && OWNED_DIRS.includes(parts[0]) && parts.every((p) => p && p !== '.' && p !== '..' && !p.includes('\\'));
}

/**
 * The absolute path of the file a manifest key names, or null unless the file exists and really lives in the install: the key is
 * an `ownedKey`, the install's folder for it (`<base>/<agents|commands|plugins|skills>`) is a real folder of `base` (not a symlink
 * elsewhere), and the file resolves, with every symlink on the way followed, to a place inside that folder. Every read, removal
 * and prune of a manifest entry goes through it, so a link planted in the install cannot lead outside it.
 */
export function ownedPath(base, key) {
  if (!ownedKey(key)) return null;
  const file = path.join(base, ...key.split('/'));
  try {
    const folder = path.join(fs.realpathSync(base), key.split('/')[0]);
    if (fs.realpathSync(path.join(base, key.split('/')[0])) !== folder) return null;
    const real = fs.realpathSync(file);
    return real.startsWith(`${folder}${path.sep}`) ? file : null;
  } catch {
    return null;
  }
}

/**
 * What of a file-copy install the package plugin makes unnecessary (ADR-037), read from its manifest: `{ manifest, remove, kept, held }`,
 * or null when `base` has no install. `remove` are `{ file, key, guard }` for the files that still have the content the install
 * wrote (nobody edited them), `kept` the keys of the files that differ, and `held` the keys of unedited files that stay because they
 * belong to a skill folder with an edited file (a skill's reference files go with its SKILL.md, which stays and still reads them);
 * a file that is gone is in none. Entries that do not resolve to a file inside the install's own folders (see `ownedPath`) are ignored.
 */
export function removable(base) {
  const manifest = readJsonIfExists(path.join(base, MANIFEST));
  if (!manifest) return null;
  const remove = [];
  const kept = [];
  for (const [key, guard] of Object.entries(manifest.files ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    const file = ownedPath(base, key);
    if (!file) continue;
    if (sha256(fs.readFileSync(file)) === guard) remove.push({ file, key, guard });
    else kept.push(key);
  }
  const skillOf = (key) => (key.startsWith('skills/') ? key.split('/').slice(0, 2).join('/') : null);
  const editedSkills = new Set(kept.map(skillOf).filter(Boolean));
  const held = remove.filter((f) => editedSkills.has(skillOf(f.key))).map((f) => f.key);
  return { manifest, remove: remove.filter((f) => !held.includes(f.key)), kept, held };
}

/** The manifest text once `keys` are gone from it, or null when no file is left (the manifest goes too). */
export function manifestWithout(manifest, keys) {
  const files = Object.fromEntries(Object.entries(manifest.files ?? {}).filter(([k]) => !keys.includes(k)));
  if (!Object.keys(files).length) return null;
  const provenance = Object.fromEntries(Object.entries(manifest.provenance ?? {}).filter(([k]) => !keys.includes(k)));
  return `${JSON.stringify({ ...manifest, files, provenance }, null, 2)}\n`;
}

/** The manifest of `base` as it should be now: entries whose file is gone dropped, so a removal that was skipped (the file changed meanwhile) keeps its record. `{ manifest, text }`, `text` null when nothing is left. */
export function settledManifest(base) {
  const manifest = readJsonIfExists(path.join(base, MANIFEST));
  if (!manifest) return null;
  const gone = Object.keys(manifest.files ?? {}).filter((k) => ownedKey(k) && !fs.existsSync(path.join(base, ...k.split('/'))));
  return { manifest, text: manifestWithout(manifest, gone) };
}

/** Remove the folders a removal left empty: under `base/skills`, and `agents`, `commands` and `plugins` themselves (never `base`). */
export function pruneEmptyDirs(base) {
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) walk(path.join(dir, e.name));
    if (!fs.readdirSync(dir).length) fs.rmdirSync(dir);
  };
  for (const d of OWNED_DIRS) {
    const dir = path.join(base, d);
    if (fs.existsSync(dir) && fs.lstatSync(dir).isDirectory()) walk(dir);
  }
}

/** The key of the pointer plugin in an install's manifest. */
export const POINTER_KEY = 'plugins/brief2app.js';

/**
 * Whether `text` is exactly the pointer file `brief2app opencode install` writes (`pointerText`, unchanged since the first install):
 * the generated header, then the one re-export of a `file:` URL that ends in `opencode/plugin.mjs`. The text is rebuilt from the plugin
 * folder the URL names and must match byte for byte, so a file with another header, an extra line, other code or a different export is not it.
 */
export function isGeneratedPointer(text) {
  const url = /^\/\/ generated by brief2app opencode install: edits are overwritten\nexport \{ default \} from ("file:\/\/[^"\n\\]+");\n$/.exec(text)?.[1];
  if (!url) return false;
  try {
    const entry = fileURLToPath(JSON.parse(url));
    return path.basename(entry) === 'plugin.mjs' && path.basename(path.dirname(entry)) === 'opencode' && pointerText(path.dirname(path.dirname(entry))) === text;
  } catch { return false; }
}

/**
 * What `uninstall` does with the pointer plugin of an install that has no manifest, as `'none'` (no pointer), `'generated'` (it is
 * exactly what the install writes, see `isGeneratedPointer`: nothing in it is the user's, so it can go) or `'edited'` (anything else:
 * it stays, and the user deletes it). A pointer that does not resolve to a file inside the install's `plugins` folder counts as none.
 */
export function manifestlessPointer(base) {
  const file = ownedPath(base, POINTER_KEY);
  if (!file) return 'none';
  try { return isGeneratedPointer(fs.readFileSync(file, 'utf8')) ? 'generated' : 'edited'; } catch { return 'edited'; }
}

/**
 * Remove a file-copy install from `base`: the files its manifest lists that nobody edited (`removed`), the manifest itself once none is
 * left, and the folders that were emptied. Edited files stay (`kept`), and so do the unedited ones of a skill folder that has an edited
 * file (`held`). `{ found, removed, kept, held, manifest }`, paths relative to `base`; `dryRun` only reports.
 * Without a manifest nothing says which files the install wrote, so the agents, skills and commands are never touched (`manifest: false`:
 * the user deletes them), and only the pointer plugin is judged on its own content (`manifestlessPointer`): a generated one is removed,
 * an edited one is `kept`.
 */
export function uninstall(base, { dryRun = false } = {}) {
  const r = removable(base);
  if (!r) {
    const state = manifestlessPointer(base);
    if (state === 'none') return { found: false, removed: [], kept: [], held: [], manifest: false };
    if (state === 'generated' && !dryRun) {
      fs.rmSync(path.join(base, ...POINTER_KEY.split('/')), { force: true });
      pruneEmptyDirs(base);
    }
    return { found: true, removed: state === 'generated' ? [POINTER_KEY] : [], kept: state === 'edited' ? [POINTER_KEY] : [], held: [], manifest: false };
  }
  const removed = r.remove.map((f) => f.key);
  if (!dryRun) {
    for (const f of r.remove) fs.rmSync(f.file, { force: true });
    const after = settledManifest(base);
    if (after.text === null) fs.rmSync(path.join(base, MANIFEST));
    else atomicWrite(path.join(base, MANIFEST), after.text);
    pruneEmptyDirs(base);
  }
  return { found: true, removed, kept: r.kept, held: r.held, manifest: true };
}

/** The plugin pointer file: opencode loads it from plugins/ and the `export` runs the real entry in this plugin folder. */
export function pointerText(pluginRoot) {
  const entry = pathToFileURL(path.join(pluginRoot, 'opencode', 'plugin.mjs')).href;
  return `// generated by brief2app opencode install: edits are overwritten\nexport { default } from ${JSON.stringify(entry)};\n`;
}

/**
 * The files of an install: `{ plan: [{ file, text }], present: [file] }`, absolute paths under `base`; `present` are the
 * catalog profiles already written in `base/agents`, which the install leaves alone. `profiles` is the profile catalog
 * (`{ <name>: { file, ... } }` from lib/core/profiles/catalog.mjs discover); a profile whose file is already in `base/agents`, or
 * already in opencode's format, is not copied. The model of each agent comes from `models` and `tiers` (the org's
 * agents.models and agents.tiers): they are baked in, so re-run the install after changing them.
 */
export function planInstall({ pluginRoot, base, dataDir, profiles = {}, models, tiers, orgConfigPath, selfImprove }) {
  const agentsDir = path.join(base, 'agents');
  const plan = [];
  const present = [];
  for (const name of Object.keys(profiles).sort()) {
    const src = profiles[name].file;
    if (path.dirname(path.resolve(src)) === agentsDir) { present.push(path.resolve(src)); continue; }
    const text = fs.readFileSync(src, 'utf8');
    if (readProvenance(text)) continue; // a generated profile is written to both CLIs' folders with it (ADR-036), never installed as a copy
    const exported = exportProfile(strip(text), { models, tiers, comments: [INSTALL_MARKER], meta: false });
    plan.push({ file: path.join(agentsDir, `${name}.md`), text: exported, kind: 'agent', sources: { profile: hash(text), models: hash({ model: models?.[name] ?? null, tiers: tiers ?? null }) } });
  }
  plan.push(...planSkills({ pluginRoot, dataDir, skillsDir: path.join(base, 'skills'), commandsDir: path.join(base, 'commands'), orgConfigPath, selfImprove }));
  plan.push({ file: path.join(base, 'plugins', 'brief2app.js'), text: pointerText(pluginRoot), kind: 'plugin', sources: { pointer: hash(pluginRoot) } });
  return { plan, present };
}

/**
 * Write a plan under `base` and its manifest; with `dryRun` only report. Returns `{ created, updated, unchanged, kept,
 * removed, orphaned, deferred, newFiles }`, each a list of paths relative to `base`. `present` files are never removed. `kept` are
 * files that differ from what this install wrote earlier (edited by hand, or not ours): they are never overwritten or
 * removed, unless `force` (then they are rewritten as `updated`); with `newFiles` the current version of a kept file that the plugin changed is
 * written next to it as `<file>.new` and listed in `newFiles`. `prune: false` leaves the files of a skill or role that is
 * gone, listed in `orphaned`. `skip(key)` true defers a file (a role that is running): untouched, listed in `deferred`. `inputs` (the install
 * options baked into the files) and the sources each file was rendered from go into the manifest, so a later refresh
 * can render again and say what changed.
 */
export function applyPlan(plan, { base, dryRun = false, version, present = [], inputs, force = false, newFiles = false, prune = true, skip = () => false } = {}) {
  const manifestFile = path.join(base, MANIFEST);
  const old = readJsonIfExists(manifestFile) ?? {};
  const before = old.files ?? {};
  const provenance = {};
  const result = { created: [], updated: [], unchanged: [], kept: [], removed: [], orphaned: [], deferred: [], newFiles: [] };
  const files = {};
  const rel = (f) => path.relative(base, f).split(path.sep).join('/');
  const inPlace = new Set(present.map(rel));
  const carry = (key) => { if (key in before) files[key] = before[key]; if (old.provenance?.[key]) provenance[key] = old.provenance[key]; };
  for (const { file, text, kind, sources } of plan) {
    const key = rel(file);
    const want = sha256(text);
    const have = fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null;
    if (have !== want && skip(key)) { result.deferred.push(key); carry(key); continue; }
    if (have === null) result.created.push(key);
    else if (have === want) result.unchanged.push(key);
    else if (before[key] === have || (force && key in before)) result.updated.push(key);
    else {
      result.kept.push(key);
      carry(key);
      const changed = key in before && before[key] !== want;
      if (newFiles && changed && !dryRun && !(fs.existsSync(`${file}.new`) && fs.readFileSync(`${file}.new`, 'utf8') === text)) atomicWrite(`${file}.new`, text);
      if (newFiles && changed) result.newFiles.push(`${key}.new`);
      continue;
    }
    files[key] = want;
    if (have !== want) provenance[key] = { kind, plugin: version, sources };
    else carry(key);
    if (!dryRun && have !== want) atomicWrite(file, text);
  }
  for (const [key, hashed] of Object.entries(before)) {
    if (key in files || inPlace.has(key) || result.kept.includes(key) || result.deferred.includes(key)) continue;
    const file = ownedPath(base, key);
    if (!file) continue;
    if (sha256(fs.readFileSync(file)) !== hashed) { result.kept.push(key); carry(key); continue; }
    if (!prune) { result.orphaned.push(key); carry(key); continue; }
    result.removed.push(key);
    if (!dryRun) fs.rmSync(file);
  }
  const kept = inputs ?? old.inputs;
  const manifest = `${JSON.stringify({ version: 1, ...(version ? { pluginVersion: version } : {}), ...(kept ? { inputs: kept } : {}), files, provenance }, null, 2)}\n`;
  if (!dryRun && (!fs.existsSync(manifestFile) || fs.readFileSync(manifestFile, 'utf8') !== manifest)) atomicWrite(manifestFile, manifest);
  return result;
}

const SOURCE_NAMES = Object.freeze({
  context: 'the plugin folder, data dir or install options changed',
  models: 'agents.models or agents.tiers changed',
  pointer: 'the plugin folder moved',
  profile: 'the source profile changed',
  source: 'the skill source changed',
  template: 'the notes template changed',
});

/**
 * The state of one install folder for `brief2app agents status|refresh` (ADR-034), as `{ base, found, unchecked?, entries }`;
 * `entries` are `{ file, key, kind, status, reasons, plugin, deferred? }` with the same statuses as the per-run profiles
 * (`up-to-date`, `stale`, `hand-edited`, `orphaned`, `unchecked`). It plans the install again from the options recorded in
 * the manifest (`inputs`: the org config path and self-improve mode; an install without them is `unchecked`, since what
 * was baked in cannot be known: run the install once to record them) and compares the plan with the files and the
 * manifest, which is what the install command does itself. `mode: 'status'` only reads. `mode: 'refresh'` writes what is
 * stale (`force`: hand-edited files too; `newFiles`: a `.new` next to a hand-edited one; `prune`: remove what the plugin no
 * longer ships) and skips the files of a running role (`skip(key)`). `catalogComplete: false` (the org's remote profile
 * extension is not cached) leaves agents that are not in the plan unchecked instead of orphaned.
 */
export function syncInstall({ base, pluginRoot, dataDir, profiles, models, tiers, version, mode = 'status', force = false, newFiles = false, prune = false, skip = () => false, catalogComplete = true }) {
  const manifest = readJsonIfExists(path.join(base, MANIFEST));
  if (!manifest) return { base, found: false, entries: [] };
  const was = manifest.pluginVersion ?? 'unknown';
  const inputs = manifest.inputs;
  if (!inputs) return { base, found: true, entries: [], unchecked: `installed by plugin ${was} without its options recorded: run "brief2app opencode install" once to record them` };
  const { plan, present } = planInstall({ pluginRoot, base, dataDir, profiles: typeof profiles === 'function' ? profiles() : profiles, models, tiers, orgConfigPath: inputs.orgConfigPath ?? undefined, selfImprove: inputs.selfImprove ?? undefined });
  const result = applyPlan(plan, { base, dryRun: mode !== 'refresh', version, present, force, newFiles, prune: prune && catalogComplete, skip });
  const byKey = new Map(plan.map((p) => [path.relative(base, p.file).split(path.sep).join('/'), p]));
  const entries = [];
  const add = (key, status, reasons, extra = {}) => entries.push({
    file: path.join(base, ...key.split('/')), key, kind: byKey.get(key)?.kind ?? manifest.provenance?.[key]?.kind ?? 'file', status, reasons,
    plugin: manifest.provenance?.[key]?.plugin ?? was, ...extra,
  });
  const why = (key) => {
    const changed = changedSources(manifest.provenance?.[key]?.sources, byKey.get(key)?.sources);
    return manifest.provenance?.[key]?.sources ? changed.map((n) => SOURCE_NAMES[n] ?? n) : [`no sources recorded (installed by plugin ${was})`];
  };
  for (const key of result.unchanged) add(key, 'up-to-date', []);
  for (const key of result.created) add(key, 'stale', ['not installed yet (new in this plugin, or deleted)']);
  for (const key of result.updated) add(key, 'stale', why(key));
  for (const key of result.deferred) add(key, 'stale', why(key), { deferred: true });
  for (const key of result.kept) { const reasons = byKey.has(key) ? why(key) : []; add(key, 'hand-edited', reasons, { stale: reasons.length > 0 }); }
  for (const key of [...result.removed, ...result.orphaned]) {
    if (catalogComplete || !key.startsWith('agents/')) add(key, 'orphaned', ['the plugin no longer installs this file']);
    else add(key, 'unchecked', ['its source profile is not available offline']);
  }
  return { base, found: true, result, entries };
}
