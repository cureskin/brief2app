// The plugins opencode is configured with, read from its config files: the global one (`$XDG_CONFIG_HOME/opencode`, else
// `~/.config/opencode`), `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, the project's `opencode.jsonc` and `.opencode/opencode.jsonc` (and the
// folders above it up to the repo root), and the plugin files in the `plugins` folders next to them. Only the `plugins` (or `plugin`)
// list is kept; every other value of a config file (a provider key, say) is dropped at once and never returned or logged. A file that
// exists but cannot be parsed is reported in `unreadable`: what it lists is unknown, not absent. Each plugin comes as an entry
// (`{ spec, path, boundary }`): `path` is set for a local file or folder, whose identity only its package.json establishes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonc } from '../../util/jsonc.mjs';

const CONFIG_NAMES = ['opencode.jsonc', 'opencode.json'];
const MAX_BYTES = 1_000_000;
/** Errors that mean the file is not there; any other read failure (permissions, a directory, I/O) leaves what it lists unknown. */
const ABSENT = new Set(['ENOENT', 'ENOTDIR']);

/** A plugins entry as its specifier: a string, `{ package }` or opencode 1.x's `[specifier, options]`. */
function specOf(entry) {
  if (typeof entry === 'string') return entry;
  if (Array.isArray(entry)) return specOf(entry[0]);
  if (entry && typeof entry === 'object') return typeof entry.package === 'string' ? entry.package : typeof entry.name === 'string' ? entry.name : null;
  return null;
}

function readPlugins(file) {
  let text;
  try {
    if (fs.statSync(file).size > MAX_BYTES) return { found: true, error: true };
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return ABSENT.has(err?.code) ? null : { found: true, error: true };
  }
  try {
    const parsed = parseJsonc(text);
    const list = [parsed?.plugins, parsed?.plugin].flatMap((l) => (Array.isArray(l) ? l : []));
    return { found: true, specs: list.map(specOf).filter(Boolean) };
  } catch { return { found: true, error: true }; }
}

/** What opencode loads from a `plugins` folder: `.js` and `.ts` files and plugin folders, and symlinks to either; a broken link is skipped alone. */
function pluginFiles(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.filter((e) => {
    let target = e;
    if (e.isSymbolicLink()) {
      try { target = fs.statSync(path.join(dir, e.name)); } catch { return false; }
    }
    return target.isDirectory() || (target.isFile() && /\.(js|ts)$/.test(e.name));
  }).map((e) => e.name);
}

/** The folders a project's opencode config lives in: `directory` and each parent up to (and including) the first one with `.git`. */
function projectDirs(directory) {
  const dirs = [];
  let dir = path.resolve(directory);
  for (;;) {
    dirs.push(dir);
    if (fs.existsSync(path.join(dir, '.git')) || path.dirname(dir) === dir) return dirs;
    dir = path.dirname(dir);
  }
}

const LOCAL_SPEC = /^(?:file:|\.{1,2}[\\/]|[\\/]|~[\\/]|[a-zA-Z]:[\\/])|\.(?:js|mjs|cjs|ts)$/;

/** The absolute path a local specifier names, resolved against the folder of the config file that lists it; null for a package specifier. */
function localPath(spec, { dir, home }) {
  const s = spec.startsWith('-') ? spec.slice(1) : spec;
  if (!LOCAL_SPEC.test(s)) return null;
  try {
    if (s.startsWith('file:')) return fileURLToPath(s);
  } catch { return null; }
  return s.startsWith('~') ? path.join(home, s.slice(1)) : path.resolve(dir, s);
}

/**
 * `{ specs, entries, unreadable }`: the plugin specifiers opencode is configured with for `directory` (config entries, plus the file names
 * of local plugin files), the same as `entries` (`{ spec, path, boundary }`: `path` is the local file or folder an entry loads, null for a
 * package; `boundary` is the config folder a plugin file sits in, which a package.json search never enters), and the config files that
 * exist but could not be parsed.
 */
export function configuredPlugins({ directory = process.cwd(), env = process.env, home = os.homedir() } = {}) {
  const globalDir = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
  const configDirs = [globalDir, env.OPENCODE_CONFIG_DIR, ...projectDirs(directory).flatMap((d) => [d, path.join(d, '.opencode')])].filter(Boolean);
  const files = [env.OPENCODE_CONFIG, ...configDirs.flatMap((d) => CONFIG_NAMES.map((n) => path.join(d, n)))].filter(Boolean);
  const entries = [];
  const unreadable = [];
  for (const file of files) {
    const r = readPlugins(file);
    if (!r) continue;
    if (r.error) unreadable.push(file);
    else entries.push(...r.specs.map((spec) => ({ spec, path: localPath(spec, { dir: path.dirname(file), home }), boundary: null })));
  }
  const pluginDirs = [globalDir, env.OPENCODE_CONFIG_DIR, ...projectDirs(directory).map((d) => path.join(d, '.opencode'))].filter(Boolean);
  for (const dir of pluginDirs) {
    for (const folder of ['plugins', 'plugin']) {
      for (const name of pluginFiles(path.join(dir, folder))) entries.push({ spec: name, path: path.join(dir, folder, name), boundary: dir });
    }
  }
  const seen = new Set();
  const unique = entries.filter((e) => { const key = `${e.spec}\0${e.path}`; if (seen.has(key)) return false; seen.add(key); return true; });
  return { specs: [...new Set(unique.map((e) => e.spec))], entries: unique, unreadable };
}

const COMPANIONS = Object.freeze(['ponytail', 'superpowers']);
const NPM_NAME = /^(?:@[^/@\s]+\/)?([^/@:\s]+)(?:@.*)?$/;
const ENTRY_NAMES = new Set(['index', 'server', 'plugin', 'plugins']);

/**
 * The plugin name a specifier or plugin file name stands for, lower case, or null: an npm name (`@dietrichgebert/ponytail`,
 * `ponytail@1.2`), an alias (`superpowers@git+https://...`), a `github:owner/repo` or git/https URL (the repo), a local path (its
 * file or folder name, the parent folder for `index.js`), or a plugin file (`ponytail.js`). Text elsewhere in a path never counts.
 */
export function pluginNameOf(spec) {
  const s = String(spec).trim();
  if (!s) return null;
  const strip = (name) => name.replace(/\.(git|js|mjs|cjs|ts)$/i, '').toLowerCase();
  const npm = NPM_NAME.exec(s);
  if (npm) return strip(npm[1]);
  const segments = s.replace(/[#?].*$/, '').replace(/^[a-z+]+:\/*/i, '/').split('/').filter(Boolean);
  let name = segments.pop();
  if (name && ENTRY_NAMES.has(strip(name)) && segments.length) name = segments.pop();
  return name ? strip(name) : null;
}

/**
 * The name of the package a local plugin file or folder belongs to, from the nearest package.json that has a `name` (read from the
 * entry's own folder upwards, never into `boundary`, never past the filesystem root), lower case and without its scope; null when
 * there is none or one cannot be read. A file's or folder's own name proves nothing: `/home/ponytail/index.js` is whatever plugin
 * its package.json says it is.
 */
export function localPluginName(file, boundary = null) {
  let dir;
  try { dir = fs.statSync(file).isDirectory() ? file : path.dirname(file); } catch { return null; }
  for (;;) {
    if (dir === boundary) return null;
    let manifest;
    try { manifest = fs.readFileSync(path.join(dir, 'package.json'), 'utf8'); } catch (err) {
      if (!ABSENT.has(err?.code)) return null;
    }
    if (manifest !== undefined) {
      try {
        const name = JSON.parse(manifest)?.name;
        if (typeof name === 'string' && name.trim()) return pluginNameOf(name);
      } catch { return null; }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/**
 * The plugin an entry stands for: `{ name }` when it is settled (a package specifier, or a local file or folder whose package.json
 * names its package), `{ guess }` when a local entry's path suggests a name but no package.json confirms it (ambiguous: unknown), or
 * `{}` when a local entry is some other plugin.
 */
function identify({ spec, path: file, boundary }) {
  const bare = spec.startsWith('-') ? spec.slice(1) : spec;
  if (!file) return { name: pluginNameOf(bare) };
  const name = localPluginName(file, boundary);
  if (name) return { name };
  const guess = pluginNameOf(bare.startsWith('file:') ? file : bare);
  return guess ? { guess } : {};
}

/**
 * Whether each companion plugin (ADR-031) is configured in opencode for `directory`: `{ ponytail, superpowers }`, each true, false, or null
 * (unknown) when a config file could not be read and the plugin is not listed in another one, when a local plugin file or folder is
 * named like it but no package.json confirms what it is, or when an entry that disables it (`-name`) sits next to one that enables it
 * (which wins is not settled). A disabling entry alone means not installed.
 */
export function companionsInstalled({ directory, env = process.env, home } = {}) {
  const { entries, unreadable } = configuredPlugins({ directory, env, ...(home ? { home } : {}) });
  const enabled = new Set();
  const disabled = new Set();
  const ambiguous = new Set();
  for (const entry of entries) {
    const id = identify(entry);
    const off = entry.spec.startsWith('-');
    if (id.name) (off ? disabled : enabled).add(id.name);
    else if (id.guess && !off) ambiguous.add(id.guess);
  }
  return Object.fromEntries(COMPANIONS.map((name) => {
    if (enabled.has(name)) return [name, disabled.has(name) ? null : true];
    return [name, unreadable.length || ambiguous.has(name) ? null : false];
  }));
}
