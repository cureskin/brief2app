// Install the plugin's pinned runtime dependencies into a data folder when the plugin folder has no node_modules
// (an installed plugin ships none). Runtime-neutral: Claude Code's SessionStart hook passes its plugin data folder,
// the opencode install command and plugin pass theirs. Idempotent: a stamp of package-lock.json says what is installed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { sha256 } from '../util/fsutil.mjs';

/** Every import the plugin makes of its dependencies: `yaml` (config), `ajv/dist/2020` and `ajv-formats` (schema validation). */
export const REQUIRED_IMPORTS = Object.freeze(['yaml', 'ajv/dist/2020', 'ajv-formats']);

const parseVersion = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(String(v).trim());
  return m ? { parts: [Number(m[1]), Number(m[2]), Number(m[3])], pre: Boolean(m[4]) } : null;
};
const compare = (a, b) => a.parts.reduce((d, x, i) => d || x - b.parts[i], 0);

/**
 * True when `version` satisfies `range`: an exact version, `^x.y.z`, `~x.y.z` or `>=x.y.z` (the forms package.json pins use). A prerelease
 * satisfies only the exact version, and a range this cannot read is not satisfied, so the dependencies are installed instead of trusted.
 */
export function satisfies(version, range) {
  const v = parseVersion(version);
  const m = /^(\^|~|>=)?\s*(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(String(range).trim());
  const base = m && parseVersion(m[2]);
  if (!v || !base) return false;
  if (!m[1]) return compare(v, base) === 0 && v.pre === base.pre;
  if (v.pre || compare(v, base) < 0) return false;
  if (m[1] === '>=') return true;
  const [major, minor] = base.parts;
  if (m[1] === '~') return v.parts[0] === major && v.parts[1] === minor;
  return major > 0 ? v.parts[0] === major : v.parts[1] === minor && (minor > 0 || v.parts[2] === base.parts[2]);
}

/** The package an import belongs to: `ajv/dist/2020` is `ajv`, `@scope/pkg/x` is `@scope/pkg`. */
const packageOf = (spec) => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');

/** The version of the package `spec` resolves to from the plugin folder the way Node does (its own node_modules, or a parent's), or null when the import does not resolve. */
export function resolvedVersion(root, spec) {
  let dir;
  try {
    dir = path.dirname(createRequire(path.join(root, 'package.json')).resolve(spec));
  } catch {
    return null;
  }
  const name = packageOf(spec);
  for (let d = dir; ; d = path.dirname(d)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8'));
      if (pkg.name === name) return pkg.version ?? null;
    } catch { /* no package.json here: keep walking up */ }
    if (path.dirname(d) === d) return null;
  }
}

/** True when `name` resolves from the plugin folder the way Node does: its own node_modules, or a parent's (a package manager hoists a git plugin's dependencies beside it). */
export function resolvableFrom(root, name) {
  return resolvedVersion(root, name) !== null;
}

/** True when every import the plugin makes (REQUIRED_IMPORTS) resolves from the plugin folder to a package whose version satisfies the range package.json declares, wherever it was found. */
export function depsResolvable(root) {
  let declared;
  try {
    declared = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies ?? {};
  } catch {
    return false;
  }
  return REQUIRED_IMPORTS.every((spec) => {
    const range = declared[packageOf(spec)];
    const version = range === undefined ? null : resolvedVersion(root, spec);
    return version !== null && satisfies(version, range);
  });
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
 * Make the dependencies resolvable: nothing to do when every import the plugin makes (REQUIRED_IMPORTS) resolves from the plugin folder
 * (a dev checkout's own node_modules, or a package manager that installed them beside it) to a version package.json accepts: an `ajv`
 * of another version, a missing subpath or a package of a parent folder that is too old is not enough, wherever it sits; or when `<data>/node_modules/ajv`
 * matches the lock file; otherwise `npm ci --omit=dev --ignore-scripts` in `data` (`npm install` when the plugin folder has no lock file).
 * `also` lists other data folders (the other CLI's) that may already hold them. Returns 'present' | 'installed' | 'no-data-dir'.
 */
export function ensureDeps({ root, data, also = [], run = execFileSync }) {
  if (!data) return 'no-data-dir';
  if (depsResolvable(root)) return 'present';
  const { stamp: want, lock } = depsStamp(root);
  // `also`: other plugin data folders (the other CLI's); one that already holds these dependencies makes an install needless (ADR-038).
  const holds = (dir) => fs.existsSync(path.join(dir, '.deps-sha256')) && fs.readFileSync(path.join(dir, '.deps-sha256'), 'utf8') === want && fs.existsSync(path.join(dir, 'node_modules', 'ajv'));
  if ([data, ...also].some(holds)) return 'present';
  const stamp = path.join(data, '.deps-sha256');
  fs.mkdirSync(data, { recursive: true });
  fs.copyFileSync(path.join(root, 'package.json'), path.join(data, 'package.json'));
  if (lock) fs.copyFileSync(path.join(root, 'package-lock.json'), path.join(data, 'package-lock.json'));
  run('npm', [lock ? 'ci' : 'install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: data, stdio: ['ignore', 'ignore', 'pipe'], timeout: 120_000 });
  fs.writeFileSync(stamp, want);
  return 'installed';
}
