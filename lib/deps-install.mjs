// Install the plugin's pinned runtime dependencies into a data folder when the plugin folder has no node_modules
// (an installed plugin ships none). Runtime-neutral: Claude Code's SessionStart hook passes its plugin data folder,
// the opencode install command and plugin pass theirs. Idempotent: a stamp of package-lock.json says what is installed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { sha256 } from './fsutil.mjs';

/** Every import the plugin makes of its dependencies: `yaml` (config), `ajv/dist/2020` and `ajv-formats` (schema validation). */
export const REQUIRED_IMPORTS = Object.freeze(['yaml', 'ajv/dist/2020', 'ajv-formats']);

/** True when `name` resolves from the plugin folder the way Node does: its own node_modules, or a parent's (a package manager hoists a git plugin's dependencies beside it). */
export function resolvableFrom(root, name) {
  try {
    createRequire(path.join(root, 'package.json')).resolve(name);
    return true;
  } catch {
    return false;
  }
}

/**
 * What the installed dependencies depend on: the lock file without the plugin's own version (a release changes nothing the
 * install needs), or, for a package a package manager unpacked without its lock file (npm leaves it out), the dependency list.
 */
export function depsStamp(root) {
  const lockFile = path.join(root, 'package-lock.json');
  if (!fs.existsSync(lockFile)) return { stamp: sha256(JSON.stringify(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies ?? {})), lock: false };
  const raw = fs.readFileSync(lockFile);
  try {
    const lock = JSON.parse(raw);
    delete lock.version;
    if (lock.packages?.['']) delete lock.packages[''].version;
    return { stamp: sha256(JSON.stringify(lock)), lock: true };
  } catch {
    return { stamp: sha256(raw), lock: true };
  }
}

/**
 * Make the dependencies resolvable: nothing to do in a dev checkout (`<root>/node_modules/ajv`), when every import the plugin makes
 * (REQUIRED_IMPORTS) resolves from the plugin folder because a package manager installed them beside it (an unrelated `ajv` in a parent folder is not enough), or when `<data>/node_modules/ajv`
 * matches the lock file; otherwise `npm ci --omit=dev --ignore-scripts` in `data` (`npm install` when the plugin folder has no lock file).
 * Returns 'present' | 'installed' | 'no-data-dir'.
 */
export function ensureDeps({ root, data, run = execFileSync }) {
  if (!data) return 'no-data-dir';
  if (fs.existsSync(path.join(root, 'node_modules', 'ajv')) || REQUIRED_IMPORTS.every((name) => resolvableFrom(root, name))) return 'present';
  const { stamp: want, lock } = depsStamp(root);
  const stamp = path.join(data, '.deps-sha256');
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === want && fs.existsSync(path.join(data, 'node_modules', 'ajv'))) return 'present';
  fs.mkdirSync(data, { recursive: true });
  fs.copyFileSync(path.join(root, 'package.json'), path.join(data, 'package.json'));
  if (lock) fs.copyFileSync(path.join(root, 'package-lock.json'), path.join(data, 'package-lock.json'));
  run('npm', [lock ? 'ci' : 'install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: data, stdio: ['ignore', 'ignore', 'pipe'], timeout: 120_000 });
  fs.writeFileSync(stamp, want);
  return 'installed';
}
