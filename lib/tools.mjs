// Optional external tools for the onboarding and impact scripts (nx, jest, ast-grep). Third-party tools need about
// 15k+ GitHub stars and must be free and open source (no paid or noncommercial tools). Detect, run if present,
// record "unavailable" otherwise. Never install or fetch anything: a repo's own node_modules/.bin comes first, then
// PATH. Every run is in the foreground with a timeout: no daemons, nothing left running.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** Environment for tool runs: no Nx daemon, cloud or TUI; no interactive prompts. */
export const TOOL_ENV = Object.freeze({ NX_DAEMON: 'false', NX_NO_CLOUD: 'true', NX_TUI: 'false', NX_SKIP_NX_CACHE: 'true', CI: 'true', NO_COLOR: '1', FORCE_COLOR: '0' });

const TIMEOUT_MS = 180000;

/**
 * Optional code-graph engines (ADR-029): used only at exactly these versions, never installed or fetched. A
 * different installed version is `unavailable: version mismatch`. Verified against each project's latest GitHub
 * release on 2026-12-28 (`gh api repos/<owner>/<repo>/releases/latest`): DeusData/codebase-memory-mcp v0.13.0,
 * colbymchenry/codegraph v1.6.7.
 */
export const PINNED = Object.freeze({ 'codebase-memory-mcp': '0.13.0', codegraph: '1.6.7' });

/**
 * Env set on every spawn of an engine. codegraph's anonymous telemetry is on by default: always off here
 * (CODEGRAPH_TELEMETRY=0 and DO_NOT_TRACK=1), and no background daemon or watcher (CODEGRAPH_NO_DAEMON=1).
 * codebase-memory-mcp collects no telemetry; its cache dir is set per call to the plugin data dir.
 */
export const ENGINE_ENV = Object.freeze({
  codegraph: Object.freeze({ CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_PROMPT_HOOK: '1' }),
  'codebase-memory-mcp': Object.freeze({}),
});

/** The env of one engine spawn: its fixed env last, so no caller can turn telemetry back on. */
export const engineEnv = (id, extra = {}) => ({ ...extra, ...(ENGINE_ENV[id] ?? {}) });

/** First x.y.z version in a tool's output (`v1.6.7`, `codegraph 1.6.7`), or null. */
export function versionIn(text) {
  const m = String(text ?? '').match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/);
  return m ? m[1] : null;
}

/** Default runner: spawnSync without a shell. Returns { code, stdout, stderr, error }. */
export function spawnRunner(cmd, args, { cwd, env = {}, timeout = TIMEOUT_MS } = {}) {
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...TOOL_ENV, ...env }, encoding: 'utf8', timeout, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error ? String(r.error.message) : null };
}

/** An executable named `name` in the repo's node_modules/.bin, or null. */
export function localBin(repoDir, name) {
  const p = path.join(repoDir, 'node_modules', '.bin', name);
  return fs.existsSync(p) ? p : null;
}

/** An executable named `name` on PATH, or null (no shell, no `which`). */
export function onPath(name, envPath = process.env.PATH ?? '') {
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch { /* next */ }
  }
  return null;
}

/**
 * How to run a tool: the repo's own binary, else PATH (when `path` is allowed). Nothing is fetched.
 * Returns { cmd, args, via } or { unavailable: reason }.
 */
export function resolveTool(name, { repoDir, bin = name, allowPath = true } = {}) {
  const local = repoDir ? localBin(repoDir, bin) : null;
  if (local) return { cmd: local, args: [], via: 'local' };
  const onp = allowPath ? onPath(bin) : null;
  if (onp) return { cmd: onp, args: [], via: 'path' };
  const why = [repoDir ? `not in ${path.join(path.basename(repoDir), 'node_modules', '.bin')}` : null, allowPath ? 'not on PATH' : null].filter(Boolean).join(', ');
  return { unavailable: `${name}: ${why}` };
}

/**
 * ast-grep (optional): `ast-grep`, else `sg`, repo-local first, then PATH. An `sg` binary counts only when its
 * `--version` says ast-grep (on Linux `sg` is often the shadow-utils group command). Returns a tool as resolveTool.
 */
export function resolveAstGrep(repoDir, { run = spawnRunner } = {}) {
  for (const bin of ['ast-grep', 'sg']) {
    const t = resolveTool('ast-grep', { repoDir, bin });
    if (t.unavailable) continue;
    if (bin === 'ast-grep') return t;
    const v = run(t.cmd, ['--version'], { cwd: repoDir, timeout: 10000 });
    if (!v.error && v.code === 0 && /ast-grep/i.test(v.stdout)) return t;
  }
  return { unavailable: 'ast-grep: neither ast-grep nor sg (ast-grep) in the repo\'s node_modules/.bin or on PATH' };
}

/**
 * Run a resolved tool and parse its output. `parse(stdout)` may throw; failures are recorded, not raised.
 * Returns { status: 'ran'|'failed'|'unavailable', via?, reason?, data? }.
 */
export function runTool(tool, args, { cwd, run = spawnRunner, parse = (s) => s, okCodes = [0], env } = {}) {
  if (tool.unavailable) return { status: 'unavailable', reason: tool.unavailable };
  const r = run(tool.cmd, [...tool.args, ...args], { cwd, env });
  if (r.error || !okCodes.includes(r.code)) {
    const msg = (r.error || r.stderr || r.stdout || `exit ${r.code}`).trim().split('\n').slice(-3).join(' ').slice(0, 300);
    return { status: 'failed', via: tool.via, reason: msg };
  }
  try {
    return { status: 'ran', via: tool.via, data: parse(r.stdout) };
  } catch (err) {
    return { status: 'failed', via: tool.via, reason: `unreadable output: ${String(err.message).slice(0, 200)}` };
  }
}

/** First JSON value in a tool's stdout (tools sometimes print a banner line before it). */
export function parseJsonOutput(text) {
  const t = String(text).trim();
  try { return JSON.parse(t); } catch { /* look for the JSON start */ }
  const i = t.search(/[[{]/);
  if (i < 0) throw new Error('no JSON in output');
  return JSON.parse(t.slice(i));
}
