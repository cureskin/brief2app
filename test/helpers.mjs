import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const FIX = path.join(ROOT, 'test', 'fixtures');

// The guards remember GitHub lookups under the data folder: a test process gets its own, never the developer's ~/.brief2app.
process.env.B2A_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-data-'));
process.on('exit', () => fs.rmSync(process.env.B2A_DATA_DIR, { recursive: true, force: true }));

/** Forget the remembered lookups, so one case's fake `gh` answers never reach the next. */
export const forgetLookups = (env = process.env) => fs.rmSync(path.join(env.B2A_SHARED_DIR || env.B2A_DATA_DIR || '', 'cache'), { recursive: true, force: true });

/** Fresh temp project + isolated cache/managed dirs. Sets env for the duration of a test. */
export function tmpProject(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-test-'));
  const saved = {};
  const env = {
    B2A_CACHE_DIR: path.join(dir, '.cache'),
    B2A_CACHE_TTL_MINUTES: undefined, // resolver uses the defaults-file TTL, not the developer's
    B2A_DATA_DIR: path.join(dir, '.plugin-data'), // engines and indexes: never the developer's plugin data dir
    B2A_ENGINES_OFFLINE: '1', // no test downloads an engine; install tests inject fetch/spawn or use local pins
    B2A_ENGINES_PINS: undefined,
    B2A_MANAGED_DIR: path.join(dir, '.managed'),
    B2A_NO_BACKOFF: '1',
    B2A_SCF_DIR: path.join(dir, '.scf'), // never the developer's downloaded SCF release
    B2A_SCF_MANIFEST: undefined,
    B2A_SESSION: 'test-session',
    BRIEF2APP_ORG_CONFIG: undefined,
    BRIEF2APP_ORG_CONFIG_AUTH: undefined,
    BRIEF2APP_REQUIRE_ORG_CONFIG: undefined,
    CLAUDE_PLUGIN_OPTION_ORGCONFIGPATH: undefined,
    CLAUDE_PLUGIN_OPTION_SELFIMPROVE: undefined,
    CLAUDE_PLUGIN_DATA: undefined,
    CLAUDE_PROJECT_DIR: dir,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
  };
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

export const readFix = (name) => JSON.parse(fs.readFileSync(path.join(FIX, 'valid', name), 'utf8'));

/** Run the CLI in `cwd`; returns {code, json, stdout, stderr}. */
export function cli(cwd, args, env = {}) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'brief2app.mjs'), ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: cwd, ...env },
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not json */ }
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

/** Run a hook script with JSON stdin. */
export function hook(name, input, env = {}) {
  forgetLookups({ ...process.env, ...env });
  const r = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'scripts', `${name}.mjs`)], {
    input: JSON.stringify(input), encoding: 'utf8', env: { ...process.env, ...env },
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* none */ }
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

/** Fake fetch: routes {url -> {status, body, headers}} or a function. Records calls. */
export function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, init });
    const r = typeof routes === 'function' ? routes(url, init, calls.length) : routes[url];
    if (!r) throw new Error(`ECONNREFUSED ${url}`);
    if (r instanceof Error) throw r;
    const headers = new Map(Object.entries(r.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    return {
      status: r.status ?? 200,
      ok: (r.status ?? 200) >= 200 && (r.status ?? 200) < 300,
      headers: { get: (k) => headers.get(k.toLowerCase()) ?? null },
      text: async () => r.body ?? '',
      json: async () => JSON.parse(r.body),
    };
  };
  fn.calls = calls;
  return fn;
}
