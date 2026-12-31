// The plugins opencode is configured with, read from its config files: the global one (`$XDG_CONFIG_HOME/opencode`, else
// `~/.config/opencode`), `OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`, the project's `opencode.jsonc` and `.opencode/opencode.jsonc` (and the
// folders above it up to the repo root), and the plugin files in the `plugins` folders next to them. Only the `plugins` (or `plugin`)
// list is kept; every other value of a config file (a provider key, say) is dropped at once and never returned or logged. A file that
// exists but cannot be parsed is reported in `unreadable`: what it lists is unknown, not absent.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJsonc } from '../jsonc.mjs';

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

/**
 * `{ specs, unreadable }`: the plugin specifiers opencode is configured with for `directory` (config entries, plus the file names of
 * local plugin files), and the config files that exist but could not be parsed.
 */
export function configuredPlugins({ directory = process.cwd(), env = process.env, home = os.homedir() } = {}) {
  const globalDir = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
  const configDirs = [globalDir, env.OPENCODE_CONFIG_DIR, ...projectDirs(directory).flatMap((d) => [d, path.join(d, '.opencode')])].filter(Boolean);
  const files = [env.OPENCODE_CONFIG, ...configDirs.flatMap((d) => CONFIG_NAMES.map((n) => path.join(d, n)))].filter(Boolean);
  const specs = [];
  const unreadable = [];
  for (const file of files) {
    const r = readPlugins(file);
    if (!r) continue;
    if (r.error) unreadable.push(file);
    else specs.push(...r.specs);
  }
  const pluginDirs = [globalDir, env.OPENCODE_CONFIG_DIR, ...projectDirs(directory).map((d) => path.join(d, '.opencode'))].filter(Boolean);
  for (const dir of pluginDirs) specs.push(...pluginFiles(path.join(dir, 'plugins')), ...pluginFiles(path.join(dir, 'plugin')));
  return { specs: [...new Set(specs)], unreadable };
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
 * Whether each companion plugin (ADR-031) is configured in opencode for `directory`: `{ ponytail, superpowers }`, each true, false, or null
 * (unknown) when a config file could not be read and the plugin is not listed in another one, or when an entry that disables it
 * (`-name`) sits next to one that enables it (which wins is not settled). A disabling entry alone means not installed.
 */
export function companionsInstalled({ directory, env = process.env, home } = {}) {
  const { specs, unreadable } = configuredPlugins({ directory, env, ...(home ? { home } : {}) });
  const enabled = specs.filter((x) => !x.startsWith('-')).map(pluginNameOf);
  const disabled = specs.filter((x) => x.startsWith('-')).map((x) => pluginNameOf(x.slice(1)));
  return Object.fromEntries(COMPANIONS.map((name) => {
    if (enabled.includes(name)) return [name, disabled.includes(name) ? null : true];
    return [name, unreadable.length ? null : false];
  }));
}
