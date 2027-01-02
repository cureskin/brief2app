// Org config resolution: sources, fetch + cache, extends chain, locked keys, merge, provenance.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadDep, PLUGIN_ROOT } from '../setup/deps.mjs';
import { validate } from '../../util/validate.mjs';
import { sha256, atomicWrite, readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import { looksLikeSecret } from '../improve/redact.mjs';
import { detectCredentials } from '../delivery/gh-auth.mjs';
import { present as memoryPresent, recall } from './org-memory.mjs';

export const SUPPORTED_SCHEMA_VERSIONS = [1];
export const MAX_BYTES = 256 * 1024;
export const MAX_EXTENDS_DEPTH = 3;
const FETCH_TIMEOUT_MS = 10_000;
const RETRIES = 2;
const DEFAULTS_FILE = path.join(PLUGIN_ROOT, 'defaults', 'org-config.default.yaml');

export class ConfigError extends Error {}

/** The source layers a top-level org config can come from, in precedence order (the managed file comes last and is not changed from here). */
export const ORG_LAYERS = Object.freeze(['flag', 'env', 'userConfig', 'remembered', 'project-file']);

export function managedDir(platform = process.platform) {
  if (process.env.B2A_MANAGED_DIR) return process.env.B2A_MANAGED_DIR;
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode';
  if (platform === 'win32') return 'C:\\Program Files\\ClaudeCode';
  return '/etc/claude-code';
}

export function cacheDir() {
  return process.env.B2A_CACHE_DIR || path.join(os.homedir(), '.brief2app', 'cache', 'config');
}

// ---------- references ----------

/** Parse a config ref into {kind, ...}. Supports a trailing #sha256=<hex> pin. */
export function parseRef(raw, projectRoot) {
  if (typeof raw !== 'string' || !raw.trim()) throw new ConfigError('Empty config reference');
  let ref = raw.trim();
  let pin;
  const pinMatch = ref.match(/#sha256=([a-fA-F0-9]{64})$/);
  if (pinMatch) {
    pin = pinMatch[1].toLowerCase();
    ref = ref.slice(0, pinMatch.index);
  } else if (ref.includes('#sha256=')) {
    throw new ConfigError(`Invalid sha256 pin in "${raw}" (need 64 hex chars)`);
  }
  if (ref.startsWith('github:')) {
    const m = ref.match(/^github:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(.+?)(?:@([A-Za-z0-9_./-]+))?$/);
    if (!m || m[3].split('/').includes('..')) throw new ConfigError(`Invalid github ref "${raw}". Expected github:owner/repo/path@ref`);
    return { kind: 'github', owner: m[1], repo: m[2], path: m[3], ref: m[4], pin, raw: ref };
  }
  if (/^[a-z]+:\/\//i.test(ref)) {
    if (!ref.startsWith('https://')) throw new ConfigError(`Only https:// URLs are allowed, got "${raw}"`);
    return { kind: 'url', url: ref, pin, raw: ref };
  }
  const expanded = ref.startsWith('~/') ? path.join(os.homedir(), ref.slice(2)) : ref;
  return { kind: 'local', path: path.resolve(projectRoot, expanded), pin, raw: ref };
}

// ---------- fetching ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchFollowSameHost(url, init, fetchImpl) {
  let current = url;
  for (let hops = 0; hops < 5; hops++) {
    const res = await fetchImpl(current, { ...init, redirect: 'manual', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      const next = new URL(res.headers.get('location'), current);
      if (next.protocol !== 'https:' || next.host !== new URL(url).host) {
        throw new ConfigError(`Refusing redirect from ${new URL(url).host} to ${next.protocol}//${next.host}`);
      }
      current = next.toString();
      continue;
    }
    return res;
  }
  throw new ConfigError(`Too many redirects for ${url}`);
}

async function fetchWithRetry(url, init, fetchImpl) {
  let lastErr;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      const res = await fetchFollowSameHost(url, init, fetchImpl);
      if (res.status >= 500) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (err) {
      if (err instanceof ConfigError) throw err;
      lastErr = err;
      if (attempt < RETRIES) await sleep(process.env.B2A_NO_BACKOFF ? 0 : 500 * 2 ** attempt);
    }
  }
  throw new Error(`Fetch failed for ${url} after ${RETRIES + 1} attempts: ${lastErr.message}`);
}

function requestFor(ref, { env, creds, authHost }) {
  if (ref.kind === 'url') {
    const headers = { Accept: 'application/yaml, text/yaml, text/plain, */*' };
    // Org auth goes only to the top-level org-config host, never to `extends` hosts elsewhere.
    if (env.BRIEF2APP_ORG_CONFIG_AUTH && authHost && new URL(ref.url).host === authHost) headers.Authorization = env.BRIEF2APP_ORG_CONFIG_AUTH;
    return { url: ref.url, headers };
  }
  const q = ref.ref ? `?ref=${encodeURIComponent(ref.ref)}` : '';
  const headers = { Accept: 'application/vnd.github.raw', 'User-Agent': 'brief2app', 'X-GitHub-Api-Version': '2022-11-28' };
  const c = creds();
  if (c.token) headers.Authorization = `Bearer ${c.token}`;
  const p = ref.path.split('/').map(encodeURIComponent).join('/');
  return { url: `https://api.github.com/repos/${ref.owner}/${ref.repo}/contents/${p}${q}`, headers };
}

/**
 * Load the text of a ref. Remote refs are cached with ETag/Last-Modified and a TTL;
 * on fetch failure the last good cached copy is used (with a warning).
 */
export async function loadRefText(ref, opts) {
  const { fetchImpl = globalThis.fetch, env = process.env, now = Date.now(), ttlMinutes = 60, warnings = [] } = opts;
  if (ref.kind === 'local') {
    let stat;
    try {
      stat = fs.statSync(ref.path);
    } catch {
      throw new ConfigError(`Config file not found: ${ref.path}`);
    }
    if (stat.size > MAX_BYTES) throw new ConfigError(`Config ${ref.path} exceeds ${MAX_BYTES} bytes`);
    return checkPin(ref, fs.readFileSync(ref.path, 'utf8'), false);
  }
  const { url, headers } = requestFor(ref, { env, authHost: opts.authHost, creds: opts.creds || (() => detectCredentials({ env })) });
  // Partitioned by auth identity (like profile snapshots), so one identity never reads another's cached copy.
  const key = headers.Authorization ? sha256(`${ref.raw}\n${sha256(headers.Authorization)}`) : sha256(ref.raw);
  const metaFile = path.join(cacheDir(), `${key}.json`);
  const bodyFile = path.join(cacheDir(), `${key}.body`);
  const cached = readJsonIfExists(metaFile);
  let cachedBody = cached && fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, 'utf8') : null;
  if (cachedBody !== null && ref.pin && sha256(cachedBody) !== ref.pin) cachedBody = null; // stale vs pin: cache miss
  if (cachedBody !== null && now - cached.fetchedAt < ttlMinutes * 60_000) {
    return checkPin(ref, cachedBody, true);
  }
  if (cachedBody !== null) {
    if (cached.etag) headers['If-None-Match'] = cached.etag;
    if (cached.lastModified) headers['If-Modified-Since'] = cached.lastModified;
  }
  try {
    const res = await fetchWithRetry(url, { headers }, fetchImpl);
    if (res.status === 304 && cachedBody !== null) {
      writeJson(metaFile, { ...cached, fetchedAt: now });
      return checkPin(ref, cachedBody, true);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${ref.raw}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_BYTES) throw new ConfigError(`Config ${ref.raw} exceeds ${MAX_BYTES} bytes`);
    const body = await res.text();
    if (Buffer.byteLength(body) > MAX_BYTES) throw new ConfigError(`Config ${ref.raw} exceeds ${MAX_BYTES} bytes`);
    const text = checkPin(ref, body, false);
    atomicWrite(bodyFile, text.text);
    writeJson(metaFile, { ref: ref.raw, fetchedAt: now, etag: res.headers.get('etag'), lastModified: res.headers.get('last-modified') });
    return text;
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    if (cachedBody !== null) {
      warnings.push(`Using cached copy of ${ref.raw}: ${err.message}`);
      return checkPin(ref, cachedBody, true);
    }
    throw new FetchFailure(err.message);
  }
}

export class FetchFailure extends Error {}

function checkPin(ref, text, fromCache) {
  const hash = sha256(text);
  if (ref.pin && ref.pin !== hash) {
    throw new ConfigError(`sha256 pin mismatch for ${ref.raw}: expected ${ref.pin}, got ${hash}`);
  }
  return { text, sha256: hash, fromCache };
}

// ---------- parsing + validation ----------

export function parseYamlSafe(text, label) {
  const YAML = loadDep('yaml');
  const doc = YAML.parseDocument(text, { schema: 'core', customTags: [], merge: false, maxAliasCount: 50, prettyErrors: true });
  const problems = [...doc.errors, ...doc.warnings];
  if (problems.length) throw new ConfigError(`YAML error in ${label}: ${problems[0].message}`);
  const value = doc.toJS({ maxAliasCount: 50 });
  if (value === null || value === undefined) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new ConfigError(`${label} must be a YAML mapping`);
  return value;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function findForbiddenKeys(v, prefix = '') {
  if (!v || typeof v !== 'object') return [];
  return Object.keys(v).flatMap((k) => {
    const key = prefix ? `${prefix}.${k}` : k;
    return FORBIDDEN_KEYS.has(k) ? [key] : findForbiddenKeys(v[k], key);
  });
}

function findSecretValues(obj, prefix = '') {
  const hits = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (looksLikeSecret(v)) hits.push(key);
    else if (v && typeof v === 'object') hits.push(...findSecretValues(v, key));
  }
  return hits;
}

export function validateLayer(obj, label, { project = false } = {}) {
  const bad = findForbiddenKeys(obj);
  if (bad.length) throw new ConfigError(`${label} contains forbidden keys at: ${bad.join(', ')}`);
  const toCheck = project && obj.schemaVersion === undefined ? { schemaVersion: 1, ...obj } : obj;
  if (toCheck.schemaVersion !== undefined && !SUPPORTED_SCHEMA_VERSIONS.includes(toCheck.schemaVersion)) {
    throw new ConfigError(
      `${label}: schemaVersion ${toCheck.schemaVersion} not supported (supported: ${SUPPORTED_SCHEMA_VERSIONS.join(', ')}). ` +
        `Run: node bin/brief2app.mjs config migrate <file>`,
    );
  }
  const { valid, errors } = validate(project ? 'project-config.schema.json' : 'org-config.schema.json', toCheck);
  if (!valid) throw new ConfigError(`${label} is invalid:\n  - ${errors.join('\n  - ')}`);
  const secrets = findSecretValues(obj);
  if (secrets.length) throw new ConfigError(`${label} contains values that look like secrets at: ${secrets.join(', ')}. Never put secrets in config.`);
  return obj;
}

// ---------- merge ----------

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function lockFor(key, locked) {
  for (const l of locked.keys()) if (key === l || key.startsWith(`${l}.`) || l.startsWith(`${key}.`)) return l;
  return null;
}

/**
 * Merge `layer` into `target` in place. Objects deep-merge, arrays/scalars replace.
 * Keys locked by an earlier layer (and their descendants) are not overridden;
 * differing attempts are recorded as conflicts.
 */
function mergeLayer(target, layer, layerName, state, prefix = '') {
  for (const [k, v] of Object.entries(layer)) {
    if (!prefix && ['locked', 'extends', 'schemaVersion', 'requireOrgConfig'].includes(k)) continue;
    const key = prefix ? `${prefix}.${k}` : k;
    const lock = lockFor(key, state.locked);
    const conflict = () => state.conflicts.push({ key, lockedBy: state.locked.get(lock), attemptedBy: layerName, attemptedValue: v });
    if (isObj(v)) {
      if (!isObj(target[k])) {
        if (lock) { conflict(); continue; }
        target[k] = {};
      }
      mergeLayer(target[k], v, layerName, state, key);
      continue;
    }
    if (lock) {
      if (JSON.stringify(target[k]) !== JSON.stringify(v)) conflict();
      continue;
    }
    target[k] = v;
    for (const p of Object.keys(state.provenance)) if (p.startsWith(`${key}.`)) delete state.provenance[p];
    state.provenance[key] = layerName;
  }
}

export function mergeLayers(layers) {
  const state = { locked: new Map(), conflicts: [], provenance: {} };
  const config = {};
  let requireOrg = false;
  for (const { name, data } of layers) {
    mergeLayer(config, data, name, state);
    if (data.requireOrgConfig === true) requireOrg = true;
    for (const key of data.locked || []) if (!state.locked.has(key)) state.locked.set(key, name);
    // compliance.lock: true locks the whole section from this layer on, like listing it in `locked`.
    if (data.compliance?.lock === true && !state.locked.has('compliance')) state.locked.set('compliance', name);
  }
  config.locked = [...state.locked.keys()];
  if (requireOrg) config.requireOrgConfig = true;
  return { config, provenance: state.provenance, conflicts: state.conflicts, locked: state.locked };
}

// ---------- source resolution ----------

/**
 * Returns the first configured org-config source, or null: the `--org-config` flag, `BRIEF2APP_ORG_CONFIG`, the plugin option
 * (`userConfigPath`), the one the workspace remembered from an earlier explicit flag (lib/core/config/org-memory.mjs), the project's
 * `.brief2app/org-config.yaml`, then the managed file. A remembered local file that is gone is skipped and named in `warnings`.
 */
export function findOrgSource({ flag, env = process.env, userConfigPath, projectRoot, warnings }) {
  if (flag && flag.trim()) return { layer: 'flag', ref: flag };
  if (env.BRIEF2APP_ORG_CONFIG && env.BRIEF2APP_ORG_CONFIG.trim()) return { layer: 'env', ref: env.BRIEF2APP_ORG_CONFIG };
  const uc = userConfigPath ?? env.CLAUDE_PLUGIN_OPTION_ORGCONFIGPATH;
  if (uc && uc.trim() && !/^\$\{user_config\./.test(uc)) return { layer: 'userConfig', ref: uc };
  const remembered = recall(projectRoot);
  if (remembered) {
    if (memoryPresent(remembered)) return { layer: 'remembered', ref: remembered.ref };
    warnings?.push(`the org config remembered for this workspace (${remembered.ref}) no longer exists, so it is ignored: pass --org-config <ref> again, or run "brief2app setup org-config --forget"`);
  }
  const projectFile = path.join(projectRoot, '.brief2app', 'org-config.yaml');
  if (fs.existsSync(projectFile)) return { layer: 'project-file', ref: projectFile };
  const managedFile = path.join(managedDir(), 'brief2app', 'org-config.yaml');
  if (fs.existsSync(managedFile)) return { layer: 'managed', ref: managedFile };
  return null;
}

/**
 * A relative `extends` inside a github: or https:// config resolves against that config's location
 * (same repo and ref, or same URL base), so a remote config can name its siblings by path.
 */
export function relativeToRemote(ref, child) {
  const [target, ...pin] = child.trim().split('#');
  const suffix = pin.length ? `#${pin.join('#')}` : '';
  if (/^(github:|[a-z]+:\/\/|[a-z]:[\\/]|~\/|\/)/i.test(target)) return child;
  if (ref.kind === 'github') {
    const joined = path.posix.normalize(path.posix.join(path.posix.dirname(ref.path), target));
    if (joined.startsWith('..')) throw new ConfigError(`extends "${child}" escapes ${ref.owner}/${ref.repo}`);
    return `github:${ref.owner}/${ref.repo}/${joined}${ref.ref ? `@${ref.ref}` : ''}${suffix}`;
  }
  if (ref.kind === 'url') return `${new URL(target, ref.url)}${suffix}`;
  return child;
}

async function loadConfigChain(source, projectRoot, opts, sources, seen = [], depth = 0) {
  const ref = parseRef(source.ref, projectRoot);
  if (depth === 0) opts = { ...opts, authHost: ref.kind === 'url' ? new URL(ref.url).host : undefined };
  const id = ref.kind === 'local' ? ref.path : ref.raw;
  if (seen.includes(id)) throw new ConfigError(`extends cycle: ${[...seen, id].join(' -> ')}`);
  const loaded = await loadRefText(ref, opts);
  const data = validateLayer(parseYamlSafe(loaded.text, source.ref), source.ref);
  sources.push({ layer: depth === 0 ? source.layer : `extends[${depth}]`, ref: id, sha256: loaded.sha256, fromCache: loaded.fromCache, ...(ref.pin ? { pin: ref.pin } : {}) });
  const chain = [];
  // A list extends several bases; earlier entries merge first, so later ones win.
  for (const parent of [].concat(data.extends ?? [])) {
    if (depth + 1 > MAX_EXTENDS_DEPTH) throw new ConfigError(`extends chain deeper than ${MAX_EXTENDS_DEPTH} levels at ${source.ref}`);
    const baseRoot = ref.kind === 'local' ? path.dirname(ref.path) : projectRoot;
    const parentRef = relativeToRemote(ref, parent);
    chain.push(...(await loadConfigChain({ layer: source.layer, ref: parentRef }, baseRoot, opts, sources, [...seen, id], depth + 1)));
  }
  chain.push({ name: depth === 0 ? `org:${source.layer}` : `extends:${id}`, data });
  return chain;
}

function requireOrgConfig(env, managedReq) {
  return env.BRIEF2APP_REQUIRE_ORG_CONFIG === '1' || managedReq === true;
}

function managedRequiresOrgConfig() {
  const f = path.join(managedDir(), 'brief2app', 'org-config.yaml');
  if (!fs.existsSync(f)) return false;
  try {
    return parseYamlSafe(fs.readFileSync(f, 'utf8'), f).requireOrgConfig === true;
  } catch {
    return true; // unreadable managed config: fail closed
  }
}

function cachedRequiresOrgConfig(ref) {
  const flagFile = path.join(cacheDir(), `${sha256(ref)}.require`);
  return fs.existsSync(flagFile);
}

/**
 * Resolve the effective config.
 * @param {object} p
 * @param {string} p.projectRoot
 * @param {string} [p.flag] --org-config value
 * @param {string} [p.userConfigPath] userConfig.orgConfigPath
 * @param {object} [p.briefPreferences]
 * @param {Function} [p.fetchImpl]
 */
export async function resolveConfig(p) {
  const { projectRoot, flag, userConfigPath, userSelfImprove, briefPreferences, env = process.env, fetchImpl, now = Date.now(), creds } = p;
  const warnings = [];
  const sources = [];
  const defaults = validateLayer(parseYamlSafe(fs.readFileSync(DEFAULTS_FILE, 'utf8'), 'defaults'), 'defaults');
  sources.push({ layer: 'defaults', ref: path.relative(PLUGIN_ROOT, DEFAULTS_FILE) });
  const layers = [{ name: 'defaults', data: defaults }];

  const source = findOrgSource({ flag, env, userConfigPath, projectRoot, warnings });
  const ttlMinutes = Number(env.B2A_CACHE_TTL_MINUTES ?? defaults.cache?.ttlMinutes ?? 60);
  if (source) {
    const applied = sources.length;
    try {
      const chain = await loadConfigChain(source, projectRoot, { fetchImpl, env, now, ttlMinutes, warnings, creds }, sources);
      layers.push(...chain);
      const org = chain[chain.length - 1].data;
      if (org.requireOrgConfig && !parseRef(source.ref, projectRoot).kind.startsWith('local')) {
        atomicWrite(path.join(cacheDir(), `${sha256(parseRef(source.ref, projectRoot).raw)}.require`), '1');
      }
    } catch (err) {
      if (!(err instanceof FetchFailure)) throw err;
      sources.length = applied; // the chain is applied whole or not at all: a source read before the failing one is not in effect
      const raw = parseRef(source.ref, projectRoot).raw;
      if (requireOrgConfig(env, managedRequiresOrgConfig()) || cachedRequiresOrgConfig(raw)) {
        throw new ConfigError(`Org config ${source.ref} could not be resolved and requireOrgConfig is set: ${err.message}`);
      }
      warnings.push(`Org config ${source.ref} unavailable (${err.message}); continuing with built-in defaults.`);
    }
  } else if (requireOrgConfig(env, managedRequiresOrgConfig())) {
    throw new ConfigError('No org config found and requireOrgConfig is set (BRIEF2APP_REQUIRE_ORG_CONFIG=1 or managed config).');
  }

  const projectFile = path.join(projectRoot, '.brief2app', 'project-config.yaml');
  if (fs.existsSync(projectFile)) {
    const data = validateLayer(parseYamlSafe(fs.readFileSync(projectFile, 'utf8'), projectFile), projectFile, { project: true });
    layers.push({ name: 'project', data });
    sources.push({ layer: 'project', ref: projectFile });
  }
  if (briefPreferences && Object.keys(briefPreferences).length) {
    layers.push({ name: 'brief', data: validateLayer(briefPreferences, 'brief preferences', { project: true }) });
    sources.push({ layer: 'brief', ref: 'brief.json#preferences' });
  }

  const { config, provenance, conflicts, locked } = mergeLayers(layers);
  config.schemaVersion = 1;
  // userConfig.selfImprove applies only when no config layer set the mode.
  const usi = userSelfImprove ?? env.CLAUDE_PLUGIN_OPTION_SELFIMPROVE;
  if (provenance['selfImprove.mode'] === 'defaults' && usi && !/^\$\{user_config\./.test(usi)) {
    if (!['off', 'local', 'on'].includes(usi)) throw new ConfigError(`selfImprove plugin option must be off|local|on, got "${usi}"`);
    const lock = lockFor('selfImprove.mode', locked);
    if (lock) {
      if (usi !== config.selfImprove.mode) conflicts.push({ key: 'selfImprove.mode', lockedBy: locked.get(lock), attemptedBy: 'userConfig', attemptedValue: usi });
    } else {
      config.selfImprove.mode = usi;
      provenance['selfImprove.mode'] = 'userConfig';
      sources.push({ layer: 'userConfig', ref: 'selfImprove' });
    }
  }
  return { config, provenance, sources, conflicts, warnings, resolvedAt: new Date(now).toISOString() };
}

/** schemaVersion migration. v1 is current; future versions add steps here. */
export function migrate(obj) {
  const v = obj.schemaVersion ?? 0;
  if (v === 1) return { changed: false, config: obj };
  if (v === 0) return { changed: true, config: { schemaVersion: 1, ...obj } };
  throw new ConfigError(`Cannot migrate schemaVersion ${v}: newer than this plugin supports.`);
}
