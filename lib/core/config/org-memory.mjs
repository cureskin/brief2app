// The org config a person gave explicitly (`--org-config <ref>` on init-run or onboard init) is remembered in the workspace's own
// brief2app state, so every later command in either CLI uses it without the flag. One small file in the state folder both CLIs
// share (ADR-036), `.brief2app/org-config-source.json`: nothing is written into opencode's or Claude Code's config files, and
// plugin options and environment still win over it (lib/core/config/resolve.mjs `findOrgSource`: flag, env, plugin option, remembered,
// the project's `.brief2app/org-config.yaml`, the managed file). A local path is stored absolute; a reference that is gone is skipped
// with a warning, never an error, so a copied state folder from another machine does not break a run.
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, readJsonIfExists } from '../../util/fsutil.mjs';

export const MEMORY_FILE = path.join('.brief2app', 'org-config-source.json');
const memoryFile = (projectRoot) => path.join(projectRoot, MEMORY_FILE);

/** True for a reference that is safe to keep and pass on: a string without a quote, a line break or a NUL. */
const usable = (ref) => typeof ref === 'string' && ref.trim() !== '' && !/['"\n\r\0]/.test(ref);

/** The remembered `{ ref, rememberedAt, runtime }`, or null when there is none or the file is not one of ours. */
export function recall(projectRoot) {
  let data;
  try { data = readJsonIfExists(memoryFile(projectRoot)); } catch { return null; }
  if (!data || data.version !== 1 || !usable(data.ref)) return null;
  return { ref: data.ref.trim(), rememberedAt: data.rememberedAt ?? null, runtime: data.runtime ?? null };
}

/**
 * Remember `parsed` (the `parseRef` result of the flag the person gave): a local path as its absolute path (plus the sha256 pin),
 * any other reference as given. Returns the stored entry, or null when the reference cannot be kept.
 */
export function remember(projectRoot, parsed, { runtime = null, now = Date.now() } = {}) {
  const ref = parsed.kind === 'local' ? `${parsed.path}${parsed.pin ? `#sha256=${parsed.pin}` : ''}` : parsed.raw + (parsed.pin ? `#sha256=${parsed.pin}` : '');
  if (!usable(ref)) return null;
  const entry = { version: 1, ref, rememberedAt: new Date(now).toISOString(), runtime };
  const current = recall(projectRoot);
  if (current?.ref === ref) return current;
  fs.mkdirSync(path.dirname(memoryFile(projectRoot)), { recursive: true });
  atomicWrite(memoryFile(projectRoot), `${JSON.stringify(entry, null, 2)}\n`);
  return { ref, rememberedAt: entry.rememberedAt, runtime };
}

/** Forget it. True when there was one. */
export function forget(projectRoot) {
  try { fs.rmSync(memoryFile(projectRoot)); return true; } catch { return false; }
}

/** The local file a remembered reference names when it is a local path, else null (a github: or https: reference). */
export function localPathOf(ref) {
  if (/^(github:|[a-z]+:\/\/)/i.test(ref)) return null;
  return ref.replace(/#sha256=[a-fA-F0-9]{64}$/, '');
}

/** Whether a remembered reference can still be used: a remote one always can, a local one while its file exists. */
export function present(entry) {
  const local = localPathOf(entry.ref);
  return !local || fs.existsSync(local);
}
