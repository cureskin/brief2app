// Optional external tools for the onboarding and impact scripts (nx, jest, ast-grep). Third-party tools need about
// 15k+ GitHub stars and must be free and open source (no paid or noncommercial tools). Detect, run if present,
// record "unavailable" otherwise. Never install or fetch anything here: a repo's own node_modules/.bin comes first,
// then PATH. The two code-graph engines are the exception: the plugin installs them itself at the versions pinned
// below, into its data dir (lib/infra/engines/install.mjs, ADR-030). Every run is in the foreground with a timeout: no
// daemons, nothing left running.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/** Environment for tool runs: no Nx daemon, cloud or TUI; no interactive prompts. */
export const TOOL_ENV = Object.freeze({ NX_DAEMON: 'false', NX_NO_CLOUD: 'true', NX_TUI: 'false', NX_SKIP_NX_CACHE: 'true', CI: 'true', NO_COLOR: '1', FORCE_COLOR: '0' });

const TIMEOUT_MS = 180000;

/**
 * The code-graph engines (ADR-029, ADR-030): required, installed by the plugin at exactly these versions into its
 * data dir, and used only at these versions. A different version is `unavailable: version mismatch`. Verified
 * against each project's latest GitHub release on 2026-12-28 (`gh api repos/<owner>/<repo>/releases/latest`):
 * DeusData/codebase-memory-mcp v0.13.0, colbymchenry/codegraph v1.6.7. A pin bump changes the version here, the
 * matching PINNED_INSTALL entry (sha256 or lockfile) and nothing else, in one plugin PR (docs/ORG-SETUP.md §10).
 */
export const PINNED = Object.freeze({ 'codebase-memory-mcp': '0.13.0', codegraph: '1.6.7' });

/**
 * Where each pinned engine comes from and how its bytes are checked (ADR-030). Official sources only:
 * - codebase-memory-mcp: the project's GitHub release archive for the platform (the `-portable` static build on
 *   Linux, as its own install.sh picks), checked against the sha256 below before anything is written. The values
 *   are the release's checksums.txt, cross-checked with GitHub's asset digests, 2026-12-28. Only the binary is
 *   extracted; the archive's install.sh (which registers MCP servers and hooks in agent configs) is never run. The
 *   npm package of the same name is not used: it needs its postinstall script, which downloads the same archive.
 * - codegraph: the npm package and its per-platform bundle (a vendored Node runtime), installed with `npm ci
 *   --ignore-scripts` from the lockfile committed in `lock` (sha512 integrity for every package; npm refuses a
 *   mismatch). Neither package has an install script. The platform bundle's launcher is run directly, never the
 *   npm shim, whose fallback would download a bundle from GitHub without the lockfile check.
 * `versionArgs` prints the version; the installer runs it once and refuses a binary that reports another version.
 * Platforms are `<process.platform>-<process.arch>`; others have no pinned build (set the engine's key to off).
 */
export const PINNED_INSTALL = Object.freeze({
  'codebase-memory-mcp': Object.freeze({
    kind: 'release', repo: 'DeusData/codebase-memory-mcp', tag: 'v0.13.0', bin: 'codebase-memory-mcp', versionArgs: Object.freeze(['--version']),
    assets: Object.freeze({
      'linux-x64': Object.freeze({ file: 'codebase-memory-mcp-linux-amd64-portable.tar.gz', sha256: '1d5faa15a19db9237fc5ccba5820f9c8c097b9e5001e28e99df7af98614c7681' }),
      'linux-arm64': Object.freeze({ file: 'codebase-memory-mcp-linux-arm64-portable.tar.gz', sha256: '499af48ba7988bb32c5a416bb7eadf1d199224fa9f0f05133d83bb6da300e558' }),
      'darwin-x64': Object.freeze({ file: 'codebase-memory-mcp-darwin-amd64.tar.gz', sha256: 'b09ecd25a5c48c2488372cb499ede085375eb3fd5832b6eb4560051234eab2ca' }),
      'darwin-arm64': Object.freeze({ file: 'codebase-memory-mcp-darwin-arm64.tar.gz', sha256: 'c4ec889c02b6d002173090ac12edd4e4070186b09375650bdf42336be63093ba' }),
    }),
  }),
  codegraph: Object.freeze({
    kind: 'npm', repo: 'colbymchenry/codegraph', package: '@colbymchenry/codegraph', lock: 'defaults/engines/codegraph', versionArgs: Object.freeze(['version']),
    platforms: Object.freeze(['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']),
    bin: 'node_modules/@colbymchenry/codegraph-{platform}/bin/codegraph',
  }),
});

/**
 * Env set on every spawn of an engine. codegraph's anonymous telemetry is on by default: always off here
 * (CODEGRAPH_TELEMETRY=0 and DO_NOT_TRACK=1), as are its update check (CODEGRAPH_NO_UPDATE_CHECK=1), its npm shim's
 * download fallback (CODEGRAPH_NO_DOWNLOAD=1), and any background daemon or watcher (CODEGRAPH_NO_DAEMON=1,
 * CODEGRAPH_NO_WATCH=1). codebase-memory-mcp collects no telemetry; its cache dir is set per call to the plugin data dir.
 */
export const ENGINE_ENV = Object.freeze({
  codegraph: Object.freeze({
    CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_UPDATE_CHECK: '1', CODEGRAPH_NO_DOWNLOAD: '1',
    CODEGRAPH_NO_DAEMON: '1', CODEGRAPH_NO_WATCH: '1', CODEGRAPH_NO_PROMPT_HOOK: '1',
  }),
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
