// Resolve runtime npm dependencies. Installed plugins do not ship node_modules,
// so a SessionStart hook installs them into the runtime's plugin data dir. In the repo
// (dev/CI) they resolve from the plugin root.
import { createRequire } from 'node:module';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runtime, dataDirs } from './runtime/index.mjs';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
  throw new Error(
    `Missing dependency "${name}". Run: npm ci --omit=dev --prefix "$CLAUDE_PLUGIN_DATA" ` +
      `(the brief2app SessionStart hook does this automatically; restart the session).`,
  );
}

export function pluginVersion() {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, '.claude-plugin', 'plugin.json'), 'utf8'));
  return manifest.version;
}
