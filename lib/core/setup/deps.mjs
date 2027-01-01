// Resolve runtime npm dependencies. Installed plugins do not ship node_modules,
// so a SessionStart hook installs them into the runtime's plugin data dir. In the repo
// (dev/CI) they resolve from the plugin root, and so do the dependencies a package manager installed beside it.
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runtime, dataDirs } from '../../runtime/index.mjs';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function candidates() {
  const dirs = [PLUGIN_ROOT];
  const data = process.env.B2A_DEPS_DIR || runtime().dataDir();
  if (data) dirs.push(data);
  // Dependencies installed under the other CLI resolve too (ADR-038): nothing is installed twice.
  dirs.push(...dataDirs());
  return [...new Set(dirs)];
}

export function loadDep(name) {
  const pkg = name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0];
  for (const dir of candidates()) {
    if (fs.existsSync(path.join(dir, 'node_modules', pkg, 'package.json'))) {
      return createRequire(path.join(dir, 'package.json'))(name);
    }
  }
  try {
    return createRequire(path.join(PLUGIN_ROOT, 'package.json'))(name); // an installer that put the dependencies beside the plugin folder (hoisted)
  } catch { /* not there either: the error below says how to install */ }
  throw new Error(
    `Missing dependency "${name}". Run: npm ci --omit=dev --prefix "$CLAUDE_PLUGIN_DATA" ` +
      `(the brief2app SessionStart hook does this automatically; restart the session).`,
  );
}

export function pluginVersion() {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  return manifest.version;
}

/** What `package.json` of the plugin folder says (the package opencode installs): `{ name, version, root }`; the version is the plugin's own (release-please bumps both manifests). */
export function packageInfo() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  return { name: pkg.name, version: pkg.version, root: PLUGIN_ROOT };
}
