// Engine install and update (ADR-030): the plugin installs codebase-memory-mcp and codegraph itself, at the versions
// pinned in lib/infra/tools.mjs, into its own data dir: `<data dir>/engines/<id>/<version>/`. Never globally, never with
// `npx` at call time, never into a repo. Every download is checked before it is used (a release archive against
// its pinned sha256, npm packages against the committed lockfile's sha512 integrity through `npm ci
// --ignore-scripts`), and a mismatch is refused with nothing installed. The installed binary must report the pinned
// version. `ensureEngine` is a no-op when the pinned version is present; when the plugin's pin changed it installs
// the new version and prunes the old version dirs. Updates come only as pin bumps in plugin releases; `outdated`
// reports newer upstream releases (read-only, soft offline) so a human or the retro can open a pin-bump PR.
// Tests inject `fetchImpl`, `run` and `platform`; B2A_ENGINES_PINS (tests only) replaces the sources of the pins.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { PINNED, PINNED_INSTALL, spawnRunner, engineEnv, versionIn } from '../tools.mjs';
import { PLUGIN_ROOT } from '../../core/setup/deps.mjs';
/** Install marker inside a version dir: written last, so a dir without it is an unfinished install. */
export const MARKER = '.b2a-engine.json';
/** Engine indexes and caches live next to the version dirs, in `<data dir>/engines/<id>/index`. */
export const INDEX_DIR = 'index';
export const TIMEOUTS = Object.freeze({ download: 600000, npm: 900000, tar: 300000, version: 30000, outdated: 20000 });
const VERSION_DIR = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;
const MAX_ARCHIVE = 512 * 1024 * 1024;

/** Where engines and their indexes live: `<plugin data dir>/engines`, else `~/.brief2app/engines`. Never inside a repo. */
export const engineDataDir = (dataDir) => path.join(dataDir || path.join(os.homedir(), '.brief2app'), 'engines');
export const versionDir = (enginesDir, id, version) => path.join(enginesDir, id, version);
export const indexDir = (enginesDir, id) => path.join(enginesDir, id, INDEX_DIR);
export const platformKey = (platform = process.platform, arch = process.arch) => `${platform}-${arch}`;
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const tail = (r) => String(r.error || r.stderr || r.stdout || `exit ${r.code}`).trim().split('\n').slice(-3).join(' ').slice(0, 300);

/**
 * The pin of each engine: { version, kind, repo, ... } from PINNED and PINNED_INSTALL. B2A_ENGINES_PINS (tests
 * only) names a JSON file whose entries replace an engine's sources (assets, lock, bin); the version stays PINNED's.
 */
export function enginePins(env = process.env) {
  const extra = env.B2A_ENGINES_PINS ? JSON.parse(fs.readFileSync(env.B2A_ENGINES_PINS, 'utf8')) : {};
  return Object.fromEntries(Object.keys(PINNED).map((id) => [id, { ...PINNED_INSTALL[id], ...(extra[id] ?? {}), id, version: PINNED[id] }]));
}

function readMarker(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8')); } catch { return null; }
}

const isFile = (p) => { try { const s = fs.lstatSync(p); return s.isFile(); } catch { return false; } };

/** The plugin-installed copy of an engine at its pinned version: { dir, bin, marker }, or null. */
export function installed(enginesDir, pin) {
  const dir = versionDir(enginesDir, pin.id, pin.version);
  const m = readMarker(dir);
  if (!m || m.id !== pin.id || m.version !== pin.version || typeof m.bin !== 'string') return null;
  const bin = path.join(dir, m.bin);
  return isFile(bin) ? { dir, bin, marker: m } : null;
}

/** The plugin-installed copy as a tool for lib/infra/tools.mjs runTool ({ cmd, args, via: 'plugin' }), or null. */
export function pluginTool(enginesDir, id, env = process.env) {
  const pin = enginePins(env)[id];
  const have = pin ? installed(enginesDir, pin) : null;
  return have ? { cmd: have.bin, args: [], via: 'plugin' } : null;
}

/** Version dirs of an engine other than `keep` (with or without a marker); the index dir is never one. */
export function otherVersions(enginesDir, id, keep) {
  let names;
  try { names = fs.readdirSync(path.join(enginesDir, id), { withFileTypes: true }); } catch { return []; }
  return names.filter((e) => e.isDirectory() && e.name !== keep && VERSION_DIR.test(e.name)).map((e) => e.name).sort();
}

/** Remove the version dirs of an engine other than the pinned one, and unfinished staging dirs. Returns the versions removed. */
export function prune(enginesDir, pin) {
  const removed = otherVersions(enginesDir, pin.id, pin.version);
  for (const v of removed) fs.rmSync(versionDir(enginesDir, pin.id, v), { recursive: true, force: true });
  try {
    for (const e of fs.readdirSync(path.join(enginesDir, pin.id))) {
      if (e.startsWith('.staging-') && !e.startsWith(`.staging-${process.pid}-`)) {
        const p = path.join(enginesDir, pin.id, e);
        // Only stale ones: another process may be installing right now.
        if (Date.now() - fs.statSync(p).mtimeMs > TIMEOUTS.npm * 2) fs.rmSync(p, { recursive: true, force: true });
      }
    }
  } catch { /* no engine dir yet */ }
  return removed;
}

/** Bytes of a URL (https, or a local file path / file: URL for a mirror). Throws with the URL and the cause. */
async function download(url, fetchImpl) {
  if (url.startsWith('file:') || path.isAbsolute(url)) {
    const file = url.startsWith('file:') ? fileURLToPath(url) : url;
    try { return fs.readFileSync(file); } catch (err) { throw new Error(`could not read ${file}: ${err.code ?? err.message}`, { cause: err }); }
  }
  if (!url.startsWith('https://')) throw new Error(`refusing a non-https download: ${url}`);
  let res;
  try {
    res = await fetchImpl(url, { headers: { 'User-Agent': 'brief2app' }, redirect: 'follow', signal: AbortSignal.timeout(TIMEOUTS.download) });
  } catch (err) {
    throw new Error(`could not download ${url}: ${String(err.cause?.code ?? err.cause?.message ?? err.message)}`, { cause: err });
  }
  if (!res.ok) throw new Error(`could not download ${url}: HTTP ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length > MAX_ARCHIVE) throw new Error(`${url}: ${body.length} bytes is more than the ${MAX_ARCHIVE} byte limit`);
  return body;
}

/** codebase-memory-mcp: the pinned release archive, sha256 checked before it is written, only the binary extracted. */
async function installRelease(pin, { staging, fetchImpl, run, platform }) {
  const asset = pin.assets?.[platform];
  if (!asset) throw Object.assign(new Error(`no pinned ${pin.id} ${pin.version} build for ${platform} (pinned: ${Object.keys(pin.assets ?? {}).join(', ')})`), { code: 'PLATFORM' });
  const url = asset.url ?? `https://github.com/${pin.repo}/releases/download/${pin.tag}/${asset.file}`;
  const body = await download(url, fetchImpl);
  const got = sha256(body);
  if (got !== asset.sha256) throw Object.assign(new Error(`integrity mismatch: ${asset.file} has sha256 ${got}, pinned ${asset.sha256}; refused, nothing installed`), { code: 'INTEGRITY' });
  // Gunzip here (no gzip binary needed), then extract the one member with the system tar.
  let plain;
  try { plain = zlib.gunzipSync(body, { maxOutputLength: MAX_ARCHIVE * 2 }); } catch (err) { throw new Error(`${asset.file} is not a gzip archive: ${err.message}`, { cause: err }); }
  const archive = path.join(staging, '.archive.tar');
  fs.writeFileSync(archive, plain);
  const r = run('tar', ['--no-same-owner', '-xf', archive, '-C', staging, pin.bin], { cwd: staging, timeout: TIMEOUTS.tar });
  fs.rmSync(archive, { force: true });
  if (r.error || r.code !== 0) throw new Error(`tar: ${tail(r)}`);
  const bin = path.join(staging, pin.bin);
  if (!isFile(bin)) throw new Error(`${asset.file} holds no regular file ${pin.bin}`);
  fs.chmodSync(bin, 0o755);
  // macOS: ad-hoc sign the binary, as the project's own installer does (best effort; the archive was verified).
  if (platform.startsWith('darwin-')) run('codesign', ['--sign', '-', '--force', bin], { cwd: staging, timeout: TIMEOUTS.version });
  return { bin: pin.bin, source: url, integrity: `sha256:${got}` };
}

/** Check a committed lockfile before npm runs: the pinned version, and https + sha512 integrity for every package. */
export function checkLock(lock, pin, platform) {
  const main = lock?.packages?.[`node_modules/${pin.package}`];
  if (lock?.packages?.['']?.dependencies?.[pin.package] !== pin.version || main?.version !== pin.version) {
    throw new Error(`${pin.lock}/package-lock.json does not pin ${pin.package}@${pin.version}`);
  }
  for (const [k, p] of Object.entries(lock.packages)) {
    if (!k) continue;
    if (!/^sha512-/.test(p.integrity ?? '') || !/^(https:\/\/|file:)/.test(p.resolved ?? '')) throw new Error(`${pin.lock}/package-lock.json: ${k} has no https source with sha512 integrity`);
  }
  if (!(pin.platforms ?? []).includes(platform) || !lock.packages[`node_modules/${pin.package}-${platform}`]) {
    throw Object.assign(new Error(`no pinned ${pin.id} ${pin.version} build for ${platform} (pinned: ${(pin.platforms ?? []).join(', ')})`), { code: 'PLATFORM' });
  }
  return main.integrity;
}

/** codegraph: `npm ci --ignore-scripts` from the committed lockfile (npm checks every package's sha512). */
function installNpm(pin, { staging, run, platform }) {
  const lockDir = path.resolve(PLUGIN_ROOT, pin.lock);
  const lock = JSON.parse(fs.readFileSync(path.join(lockDir, 'package-lock.json'), 'utf8'));
  const integrity = checkLock(lock, pin, platform);
  for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(lockDir, f), path.join(staging, f));
  const r = run('npm', ['ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-update-notifier'], {
    cwd: staging, timeout: TIMEOUTS.npm,
    env: { npm_config_ignore_scripts: 'true', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' },
  });
  if (r.error || r.code !== 0) {
    const msg = tail(r);
    if (/EINTEGRITY|integrity/i.test(msg)) throw Object.assign(new Error(`integrity mismatch: npm ci refused a package that does not match the lockfile: ${msg}`), { code: 'INTEGRITY' });
    throw new Error(`npm ci: ${msg}`);
  }
  let got;
  try { got = JSON.parse(fs.readFileSync(path.join(staging, 'node_modules', pin.package, 'package.json'), 'utf8')).version; } catch { got = null; }
  if (got !== pin.version) throw new Error(`npm ci installed ${pin.package}@${got ?? 'nothing'}, pinned ${pin.version}`);
  const bin = pin.bin.replace('{platform}', platform);
  if (!isFile(path.join(staging, bin))) {
    throw new Error(`npm did not install ${pin.package}-${platform} (the registry or mirror may not carry the platform bundle); brief2app never uses codegraph's own download fallback`);
  }
  return { bin, source: `npm ${pin.package}@${pin.version} (${pin.lock}/package-lock.json)`, integrity };
}

/**
 * Install one engine at its pin into `<enginesDir>/<id>/<version>`: download or npm ci into a staging dir, verify,
 * run its version command, write the marker, then move it into place. Throws with the reason; nothing half
 * installed stays behind. Returns { id, version, dir, bin, source, integrity }.
 */
export async function installEngine(pin, { enginesDir, fetchImpl = globalThis.fetch, run = spawnRunner, platform = platformKey(), now = () => new Date() } = {}) {
  const parent = path.join(enginesDir, pin.id);
  fs.mkdirSync(parent, { recursive: true });
  const staging = fs.mkdtempSync(path.join(parent, `.staging-${process.pid}-`));
  try {
    let got;
    if (pin.kind === 'release') got = await installRelease(pin, { staging, fetchImpl, run, platform });
    else if (pin.kind === 'npm') got = installNpm(pin, { staging, run, platform });
    else throw new Error(`unknown install kind "${pin.kind}"`);
    const v = run(path.join(staging, got.bin), pin.versionArgs ?? ['--version'], { cwd: staging, env: engineEnv(pin.id), timeout: TIMEOUTS.version });
    const found = versionIn(v.stdout || v.stderr);
    if (v.error || v.code !== 0 || !found) throw new Error(`the installed binary does not run: ${tail(v)}`);
    if (found !== pin.version) throw new Error(`the installed binary reports ${found}, pinned ${pin.version}; refused`);
    const marker = { id: pin.id, version: pin.version, platform, bin: got.bin, source: got.source, integrity: got.integrity, installedAt: now().toISOString() };
    fs.writeFileSync(path.join(staging, MARKER), `${JSON.stringify(marker, null, 2)}\n`);
    const dir = versionDir(enginesDir, pin.id, pin.version);
    if (installed(enginesDir, pin)) return { ...marker, dir, bin: path.join(dir, got.bin) }; // another process won the race
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(staging, dir);
    return { ...marker, dir, bin: path.join(dir, got.bin) };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Take an engine installed under another plugin data folder (the other CLI's, or an older install) instead of
 * downloading it again (ADR-038): the pinned version dir, checked by its install marker, is copied next to the shared
 * ones with a staging rename, and the engine's index is copied when the shared one has none. Returns the folder it
 * came from, or null when no other folder has the pinned version.
 */
export function adopt(pin, enginesDir, searchDirs = []) {
  for (const from of searchDirs) {
    if (path.resolve(from) === path.resolve(enginesDir)) continue;
    const have = installed(from, pin);
    if (!have) continue;
    const dest = versionDir(enginesDir, pin.id, pin.version);
    const staging = path.join(enginesDir, pin.id, `.staging-${process.pid}-adopt`);
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(staging), { recursive: true });
    fs.cpSync(have.dir, staging, { recursive: true, verbatimSymlinks: true });
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(staging, dest);
    const index = indexDir(from, pin.id);
    if (fs.existsSync(index) && !fs.existsSync(indexDir(enginesDir, pin.id))) fs.cpSync(index, indexDir(enginesDir, pin.id), { recursive: true, verbatimSymlinks: true });
    return from;
  }
  return null;
}

/**
 * Make sure the pinned version of one engine is installed. No-op when it is (status `present`); otherwise installs
 * it (status `installed`). Either way, version dirs of other pins are pruned. With `offline`, nothing is
 * downloaded and a missing engine is an error. Returns { id, version, status, dir, bin, pruned }.
 */
export async function ensureEngine(pin, { enginesDir, searchDirs = [], offline = false, ...deps } = {}) {
  let have = installed(enginesDir, pin);
  let adoptedFrom;
  if (!have) {
    adoptedFrom = adopt(pin, enginesDir, searchDirs);
    if (adoptedFrom) have = installed(enginesDir, pin);
  }
  if (have) return { id: pin.id, version: pin.version, status: 'present', dir: have.dir, bin: have.bin, pruned: prune(enginesDir, pin), ...(adoptedFrom ? { adoptedFrom } : {}) };
  if (offline) throw Object.assign(new Error('not installed, and downloads are off (B2A_ENGINES_OFFLINE=1)'), { code: 'OFFLINE' });
  const r = await installEngine(pin, { enginesDir, ...deps });
  return { id: pin.id, version: pin.version, status: 'installed', dir: r.dir, bin: r.bin, source: r.source, integrity: r.integrity, pruned: prune(enginesDir, pin) };
}

/** What `engines install --check` shows for one engine, without network or spawn. */
export function checkInstall(enginesDir, pin, platform = platformKey()) {
  const have = installed(enginesDir, pin);
  const supported = pin.kind === 'release' ? !!pin.assets?.[platform] : (pin.platforms ?? []).includes(platform);
  return { id: pin.id, pinned: pin.version, installed: !!have, ...(have ? { dir: have.dir, bin: have.bin, source: have.marker.source, integrity: have.marker.integrity, installedAt: have.marker.installedAt } : {}),
    otherVersions: otherVersions(enginesDir, pin.id, pin.version), platform, supported };
}

/** -1, 0 or 1 for two x.y.z versions (pre-release suffixes sort before the release). */
export function compareVersions(a, b) {
  const parse = (v) => { const [core, pre] = String(v).split('-'); return { n: core.split('.').map((x) => Number(x) || 0), pre: pre ?? null }; };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] < y.n[i] ? -1 : 1;
  if (x.pre === y.pre) return 0;
  if (x.pre === null) return 1;
  if (y.pre === null) return -1;
  return x.pre < y.pre ? -1 : 1;
}

/**
 * Newer upstream releases than the pins, read-only: `gh api repos/<repo>/releases/latest` for a release engine,
 * `npm view <package> version` for an npm engine. Fails soft: no network or no gh gives `status: unknown` with the
 * reason. Returns [{ id, pinned, latest, status: outdated|current|unknown, source, reason? }].
 */
export function outdated(pins, { run = spawnRunner } = {}) {
  return Object.values(pins).map((pin) => {
    const [cmd, args, source] = pin.kind === 'npm'
      ? ['npm', ['view', pin.package, 'version', '--no-update-notifier'], `npm view ${pin.package} version`]
      : ['gh', ['api', `repos/${pin.repo}/releases/latest`, '--jq', '.tag_name'], `gh api repos/${pin.repo}/releases/latest`];
    const r = run(cmd, args, { timeout: TIMEOUTS.outdated });
    const latest = r.error || r.code !== 0 ? null : versionIn(r.stdout);
    if (!latest) return { id: pin.id, pinned: pin.version, latest: null, status: 'unknown', source, reason: r.error || r.code !== 0 ? tail(r) : 'no version in the answer' };
    return { id: pin.id, pinned: pin.version, latest, status: compareVersions(latest, pin.version) > 0 ? 'outdated' : 'current', source };
  });
}
