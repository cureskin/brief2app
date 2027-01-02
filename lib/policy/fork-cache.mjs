import fs from 'node:fs';
import path from 'node:path';

export const FORK_CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_ENTRIES = 200;

/**
 * The GitHub parent of a fork, known without asking GitHub: what `improve.json` records (the user's fork and the
 * target it forks) is seeded, the rest is remembered in `<cacheDir>/cache/fork-parents.json` for an hour. Every hook is a
 * new process, so without the file each guarded push paid one `gh api` call (time-boxed at 2 s by the exec port).
 * The file lives in the shared data folder, outside any project, and only the guard writes it; a missing or unreadable
 * cache is an empty one, and a lookup that fails is not remembered.
 *
 * @param {{ cacheDir?: string, seed?: Record<string,string>, now?: () => number }} [options]
 * @returns {{ get(repo: string): string | undefined, set(repo: string, parent: string): void }}
 */
export function createForkCache({ cacheDir, seed = {}, now = Date.now } = {}) {
  const file = cacheDir ? path.join(cacheDir, 'cache', 'fork-parents.json') : null;
  const memory = new Map(Object.entries(seed));
  let stored;
  const load = () => {
    if (stored) return stored;
    try { stored = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { stored = {}; }
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) stored = {};
    return stored;
  };
  return {
    get(repo) {
      if (memory.has(repo)) return memory.get(repo);
      if (!file) return undefined;
      const hit = load()[repo];
      if (hit && typeof hit.parent === 'string' && now() - Number(hit.at) < FORK_CACHE_TTL_MS) return hit.parent;
      return undefined;
    },
    set(repo, parent) {
      memory.set(repo, parent);
      if (!file) return;
      try {
        const entries = Object.entries(load()).filter(([, v]) => now() - Number(v?.at) < FORK_CACHE_TTL_MS).slice(-MAX_ENTRIES);
        const next = { ...Object.fromEntries(entries), [repo]: { parent, at: now() } };
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(next));
        fs.renameSync(tmp, file);
        stored = next;
      } catch { /* a cache that cannot be written only costs the next lookup */ }
    },
  };
}
