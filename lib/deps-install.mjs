// Install the plugin's pinned runtime dependencies into a data folder when the plugin folder has no node_modules
// (an installed plugin ships none). Runtime-neutral: Claude Code's SessionStart hook passes its plugin data folder,
// the opencode install command and plugin pass theirs. Idempotent: a stamp of package-lock.json says what is installed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sha256 } from './fsutil.mjs';

/**
 * Make `ajv` resolvable: nothing to do in a dev checkout (`<root>/node_modules/ajv`) or when `<data>/node_modules/ajv`
 * matches the lock file; otherwise `npm ci --omit=dev --ignore-scripts` in `data`. Returns 'present' | 'installed' | 'no-data-dir'.
 */
export function ensureDeps({ root, data, run = execFileSync }) {
  if (!data) return 'no-data-dir';
  if (fs.existsSync(path.join(root, 'node_modules', 'ajv'))) return 'present';
  const lock = fs.readFileSync(path.join(root, 'package-lock.json'));
  const stamp = path.join(data, '.deps-sha256');
  const want = sha256(lock);
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === want && fs.existsSync(path.join(data, 'node_modules', 'ajv'))) return 'present';
  fs.mkdirSync(data, { recursive: true });
  fs.copyFileSync(path.join(root, 'package.json'), path.join(data, 'package.json'));
  fs.copyFileSync(path.join(root, 'package-lock.json'), path.join(data, 'package-lock.json'));
  run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: data, stdio: ['ignore', 'ignore', 'pipe'], timeout: 120_000 });
  fs.writeFileSync(stamp, want);
  return 'installed';
}
