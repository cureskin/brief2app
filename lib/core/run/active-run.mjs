import fs from 'node:fs';
import path from 'node:path';
import { appendJsonl } from '../../util/fsutil.mjs';

/** Active run (marker in .brief2app/active-run) or null; `{ runId, dir: null, corrupt: true }` when the marker holds no valid run id. */
export function activeRun(projectRoot) {
  let runId;
  try {
    runId = fs.readFileSync(path.join(projectRoot, '.brief2app', 'active-run'), 'utf8').trim();
  } catch {
    return null;
  }
  if (!/^[0-9]{8}-[0-9]{6}-[a-f0-9]{6}$/.test(runId)) return { runId, dir: null, corrupt: true };
  return { runId, dir: path.join(projectRoot, '.brief2app', 'runs', runId) };
}

/** Parsed JSON of a file, or null when it is missing or unreadable. */
export function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** One line in the run's logs/hooks.jsonl; logging never breaks a decision. */
export function hookLog(run, fields) {
  if (!run?.dir) return;
  try {
    appendJsonl(path.join(run.dir, 'logs', 'hooks.jsonl'), { ts: new Date().toISOString(), runId: run.runId, ...fields });
  } catch {
    /* logging must never break a hook */
  }
}
