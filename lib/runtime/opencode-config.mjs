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
  } catch { return null; }
  try {
    const parsed = parseJsonc(text);
    const list = [parsed?.plugins, parsed?.plugin].flatMap((l) => (Array.isArray(l) ? l : []));
    return { found: true, specs: list.map(specOf).filter(Boolean) };
  } catch { return { found: true, error: true }; }
}

function pluginFiles(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() || e.isSymbolicLink()).map((e) => e.name); } catch { return []; }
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
  for (const dir of configDirs) specs.push(...pluginFiles(path.join(dir, 'plugins')), ...pluginFiles(path.join(dir, 'plugin')));
  return { specs: [...new Set(specs)], unreadable };
}

/** What identifies each companion plugin in a plugin specifier (`@dietrichgebert/ponytail`, `superpowers@git+https://...`) or plugin file name. */
const COMPANION_SPEC = Object.freeze({ ponytail: /ponytail/i, superpowers: /superpowers/i });

/**
 * Whether each companion plugin (ADR-031) is configured in opencode for `directory`: `{ ponytail, superpowers }`, each true, false, or null
 * (unknown) when a config file could not be parsed and the plugin is not listed in another one. Nothing found anywhere is false.
 */
export function companionsInstalled({ directory, env = process.env, home } = {}) {
  const { specs, unreadable } = configuredPlugins({ directory, env, ...(home ? { home } : {}) });
  return Object.fromEntries(Object.entries(COMPANION_SPEC).map(([name, re]) => [name, specs.some((x) => re.test(x)) ? true : unreadable.length ? null : false]));
}
