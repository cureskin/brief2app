// Shared hook plumbing: stdin parsing, active-run lookup, decision output.
// Hooks must be fast (<200ms), read only local files, never use the network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendJsonl } from '../../lib/util/fsutil.mjs';
import { runtime } from '../../lib/runtime/index.mjs';

export function readInput(stdin = 0) {
  const raw = fs.readFileSync(stdin, 'utf8');
  try {
    return JSON.parse(raw || '{}');
  } catch (err) {
    throw new Error(`hook input is not JSON: ${err.message}`, { cause: err });
  }
}

/** Project root from the runtime adapter (Claude Code: CLAUDE_PROJECT_DIR), else the hook input's cwd. */
export function projectRootOf(input, env = process.env) {
  return runtime(env).projectRoot(input.cwd || process.cwd());
}

/** Active run (marker in .brief2app/active-run) or null. */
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

export function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function hookLog(run, fields) {
  if (!run?.dir) return;
  try {
    appendJsonl(path.join(run.dir, 'logs', 'hooks.jsonl'), { ts: new Date().toISOString(), runId: run.runId, ...fields });
  } catch {
    /* logging must never break a hook */
  }
}

export const allow = () => ({ exitCode: 0, stdout: '' });

export const deny = (reason) => ({
  exitCode: 0,
  stdout: JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `brief2app: ${reason}` },
  }),
});

/**
 * Run a hook's decide() with the right failure mode.
 * failClosed: crash => exit 2 (blocks the tool call). Otherwise crash => warning, allow.
 */
export async function runHook(decide, { failClosed }) {
  let result;
  try {
    result = await decide(readInput());
  } catch (err) {
    const msg = `brief2app hook error: ${err.message}`;
    if (failClosed) {
      process.stderr.write(`${msg} (failing closed)\n`);
      process.exit(2);
    }
    process.stdout.write(JSON.stringify({ systemMessage: `${msg} (ignored)` }));
    process.exit(0);
  }
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}

export const isMain = (metaUrl) => process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(metaUrl));
