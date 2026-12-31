#!/usr/bin/env node
// SessionStart: installed plugins do not ship node_modules. Install pinned runtime
// dependencies into ${CLAUDE_PLUGIN_DATA} when package-lock.json changes.
import { fileURLToPath } from 'node:url';
import { ensureDeps } from '../../lib/deps-install.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));

try {
  ensureDeps({ root, data: process.env.CLAUDE_PLUGIN_DATA });
} catch (err) {
  process.stdout.write(JSON.stringify({ systemMessage: `brief2app: could not install dependencies into plugin data dir: ${String(err.stderr || err.message).slice(0, 300)}. Run: cd "$CLAUDE_PLUGIN_DATA" && npm ci --omit=dev` }));
}
