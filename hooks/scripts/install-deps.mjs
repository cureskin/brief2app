#!/usr/bin/env node
// SessionStart: installed plugins do not ship node_modules. Install pinned runtime
// dependencies into ${CLAUDE_PLUGIN_DATA} when package-lock.json changes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { sha256 } from '../../lib/fsutil.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const data = process.env.CLAUDE_PLUGIN_DATA;

function main() {
  if (!data) return; // dev checkout: deps come from the repo's node_modules
  if (fs.existsSync(path.join(root, 'node_modules', 'ajv'))) return;
  const lock = fs.readFileSync(path.join(root, 'package-lock.json'));
  const stamp = path.join(data, '.deps-sha256');
  const want = sha256(lock);
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === want && fs.existsSync(path.join(data, 'node_modules', 'ajv'))) return;
  fs.mkdirSync(data, { recursive: true });
  fs.copyFileSync(path.join(root, 'package.json'), path.join(data, 'package.json'));
  fs.copyFileSync(path.join(root, 'package-lock.json'), path.join(data, 'package-lock.json'));
  execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: data, stdio: ['ignore', 'ignore', 'pipe'], timeout: 120_000 });
  fs.writeFileSync(stamp, want);
}

try {
  main();
} catch (err) {
  process.stdout.write(JSON.stringify({ systemMessage: `brief2app: could not install dependencies into plugin data dir: ${String(err.stderr || err.message).slice(0, 300)}. Run: cd "$CLAUDE_PLUGIN_DATA" && npm ci --omit=dev` }));
}
