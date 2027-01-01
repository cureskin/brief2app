// Secure Controls Framework (SCF) lookups. The catalogue is a reference used unmodified and attributed under CC BY-ND 4.0
// (docs/compliance/SCF.md): the pinned official JSON export is downloaded into the plugin data dir, checked against the
// pinned SHA-256 and read as published. Only ids, titles, domain names and mapping references are exposed; SCF text is
// never rewritten, and the org's overlay (a filter and notes keyed by SCF id) is applied after loading.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_ROOT } from '../setup/deps.mjs';
import { atomicWrite, sha256 } from '../../util/fsutil.mjs';
import { runtime, dataDirs } from '../../runtime/index.mjs';

export const MANIFEST = path.join(PLUGIN_ROOT, 'defaults', 'compliance', 'scf.json');
export const VENDOR_DIR = path.join(PLUGIN_ROOT, 'vendor', 'scf');
export const LICENCE_URL = 'https://creativecommons.org/licenses/by-nd/4.0/legalcode.en';
export const ATTRIBUTION = 'brief2app includes the Secure Controls Framework® (SCF) content, © Secure Controls Framework Council, LLC, used under the Creative Commons Attribution-NoDerivatives 4.0 International Public License '
  + `(${LICENCE_URL}). Source: https://securecontrolsframework.com. No changes were made to the SCF content.`;
export const SCF_ID_RE = /^[A-Z]{3}-[0-9]{2}(\.[0-9]+)*$/;
export const OFF = 'off';

/**
 * The pins: defaults/compliance/scf.json and vendor/scf/<release>/SHA256SUMS. B2A_SCF_MANIFEST (tests only) points to
 * another scf.json whose checksums are in vendor/<release>/SHA256SUMS next to it.
 */
function pins(env = process.env) {
  const file = env.B2A_SCF_MANIFEST || MANIFEST;
  return { file, vendor: env.B2A_SCF_MANIFEST ? path.join(path.dirname(file), 'vendor') : VENDOR_DIR, manifest: JSON.parse(fs.readFileSync(file, 'utf8')) };
}

export const defaultRelease = (env = process.env) => pins(env).manifest.default;

/** A pinned release: { release, file, bytes, url, commit, sources, sha256, attributionFile }; throws for an unknown one. */
export function releaseInfo(release, env = process.env) {
  const { manifest, vendor } = pins(env);
  const r = manifest.releases?.[release];
  if (!r) throw new Error(`SCF release ${release} is not pinned (pinned: ${Object.keys(manifest.releases ?? {}).join(', ') || 'none'}; use one of them or off)`);
  const sums = path.join(vendor, release, 'SHA256SUMS');
  const line = fs.existsSync(sums) ? fs.readFileSync(sums, 'utf8').split('\n').find((l) => l.trim().endsWith(`  ${r.file}`)) : undefined;
  const hash = line?.trim().split(/\s+/)[0];
  if (!/^[a-f0-9]{64}$/.test(hash ?? '')) throw new Error(`SCF release ${release}: no sha256 for ${r.file} in ${sums}`);
  return { release, ...r, sources: r.sources ?? {}, sha256: hash, attributionFile: path.join(vendor, release, 'ATTRIBUTION.md') };
}

/** Where downloaded releases live: $B2A_SCF_DIR, else <the runtime's plugin data dir>/scf, else ~/.brief2app/scf. */
export function dataDir(env = process.env) {
  return env.B2A_SCF_DIR || path.join(runtime(env).dataDir() || path.join(os.homedir(), '.brief2app'), 'scf');
}
export const dataFile = (info, dir = dataDir()) => path.join(dir, info.release, info.file);

/** Folders to look for a downloaded release: where `dataDir` puts it, then the SCF folder of every other plugin data dir (ADR-038). */
export function searchDirs(env = process.env) {
  if (env.B2A_SCF_DIR) return [env.B2A_SCF_DIR];
  return [...new Set([dataDir(env), ...dataDirs(env).map((d) => path.join(d, 'scf'))])];
}

function outsidePlugin(file) {
  const rel = path.relative(PLUGIN_ROOT, path.resolve(file));
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new Error(`refusing to write SCF data inside the plugin (${file}): vendor/scf holds only the attribution and checksums`);
}

/** Download the pinned release into the data dir and check its sha256 before saving it. Skips a file already verified. */
export async function fetchRelease({ release = defaultRelease(), dir = dataDir(), fetchImpl = globalThis.fetch, env = process.env } = {}) {
  if (release === OFF) throw new Error('SCF disabled (compliance.scf.release: off)');
  const info = releaseInfo(release, env);
  const file = dataFile(info, dir);
  outsidePlugin(file);
  if (fs.existsSync(file) && sha256(fs.readFileSync(file)) === info.sha256) return { release, file, fetched: false, sha256: info.sha256 };
  // The same release downloaded under the other CLI is used as it is (its sha256 is checked), not fetched again.
  for (const other of dir === dataDir(env) ? searchDirs(env) : []) {
    const found = dataFile(info, other);
    if (other !== dir && fs.existsSync(found) && sha256(fs.readFileSync(found)) === info.sha256) return { release, file: found, fetched: false, sha256: info.sha256 };
  }
  const res = await fetchImpl(info.url, { headers: { 'User-Agent': 'brief2app' }, signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`Cannot fetch SCF ${release} from ${info.url}: HTTP ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  const got = sha256(body);
  if (got !== info.sha256) throw new Error(`SCF ${release}: downloaded file has sha256 ${got}, expected ${info.sha256}; not saved`);
  atomicWrite(file, body);
  return { release, file, fetched: true, sha256: got, bytes: body.length };
}

const loaded = new Map();
/**
 * The catalogue of a release, or null when the release is off. Throws when the file is missing (code SCF_MISSING) or
 * does not match the pinned sha256.
 */
export function load({ release = defaultRelease(), dir, env = process.env } = {}) {
  if (release === OFF) return null;
  const info = releaseInfo(release, env);
  const dirs = dir ? [dir] : searchDirs(env);
  const file = dirs.map((d) => dataFile(info, d)).find((f) => fs.existsSync(f)) ?? dataFile(info, dirs[0]);
  if (!fs.existsSync(file)) throw Object.assign(new Error(`SCF ${release} is not downloaded: run "brief2app compliance scf fetch"`), { code: 'SCF_MISSING' });
  const stat = fs.statSync(file);
  const key = `${file}\n${stat.size}\n${stat.mtimeMs}\n${info.sha256}`;
  if (loaded.has(key)) return loaded.get(key);
  const body = fs.readFileSync(file);
  if (sha256(body) !== info.sha256) throw new Error(`SCF ${release}: ${file} does not match the pinned sha256 ${info.sha256}; refusing to load it (delete it and run "brief2app compliance scf fetch")`);
  const cat = catalogue(JSON.parse(body.toString('utf8')), info);
  loaded.set(key, cat);
  return cat;
}

/** load() for gates and scope: { scf } when loaded, { scf: null } when off or not downloaded, { scf: null, error } otherwise. */
export function loadIfPresent(opts = {}) {
  try {
    return { scf: load(opts), missing: false };
  } catch (err) {
    return err.code === 'SCF_MISSING' ? { scf: null, missing: true } : { scf: null, missing: false, error: err.message };
  }
}

/** A clause id in one comparable form: case, §, Article/Art., ISO's A. prefix, s<section> and NIST's zero padding. */
export function normClause(s) {
  return String(s).toLowerCase().replace(/§/g, '').replace(/\b(article|art\.)\s*/g, '').replace(/\s+/g, '')
    .replace(/^\d+cfr/, '').replace(/^a\.(?=\d)/, '').replace(/^s(?=\d)/, '').replace(/\b([a-z]{2})-(\d)(?!\d)/g, '$1-0$2');
}
/** True when an SCF requirement id is the clause or lies under it (8.15 under 8, CC7.2-POF1 under CC7.2). */
const under = (id, clause) => id === clause || (id.startsWith(clause) && /[.(-]/.test(id[clause.length]));

/** Index the parsed export: ids, titles, domains and mapping references; nothing else of the SCF text is kept. */
export function catalogue(doc, info) {
  const domains = new Map((doc.domains ?? []).map((d) => [d.identifier, d.name]));
  const controls = new Map();
  for (const c of doc.controls ?? []) {
    controls.set(c.scf_id, { id: c.scf_id, title: c.scf_control_name, domain: c.scf_domain_identifier, mappings: (c.mappings ?? []).map((m) => ({ source: m.focal_document_identifier, framework: m.framework, ids: m.ids ?? [] })) });
  }
  const bySource = new Map();
  for (const c of controls.values()) {
    for (const m of c.mappings) {
      if (!bySource.has(m.source)) bySource.set(m.source, []);
      for (const id of m.ids) bySource.get(m.source).push({ norm: normClause(id), scf: c.id });
    }
  }
  const sourcesOf = (frameworkId) => info.sources[frameworkId];
  const brief = (c) => ({ id: c.id, title: c.title, domain: c.domain });
  return {
    release: info.release,
    version: doc.metadata?.version,
    attribution: ATTRIBUTION,
    size: controls.size,
    sourcesOf,
    /** SCF controls SCF maps to a brief2app framework, with the requirement ids; null when the release has no focal document for it. */
    controlsFor(frameworkId) {
      const srcs = sourcesOf(frameworkId);
      if (!srcs) return null;
      return [...controls.values()].filter((c) => c.mappings.some((m) => srcs.includes(m.source)))
        .map((c) => ({ ...brief(c), refs: c.mappings.filter((m) => srcs.includes(m.source)).map(({ source, ids }) => ({ source, ids })) }));
    },
    control: (id) => controls.get(id),
    domainOf(id) {
      const d = controls.get(id)?.domain ?? /^([A-Z]{3})-/.exec(id)?.[1];
      return d && domains.has(d) ? { id: d, name: domains.get(d) } : undefined;
    },
    /** SCF ids whose published mapping for the framework names the clause or a part of it ("AU-2, AU-3" is two clauses). */
    forClause(frameworkId, clauseText) {
      const out = new Set();
      for (const src of sourcesOf(frameworkId) ?? []) {
        const entries = bySource.get(src) ?? [];
        for (const clause of String(clauseText).split(/,\s*/).map(normClause).filter(Boolean)) {
          for (const e of entries) if (under(e.norm, clause)) out.add(e.scf);
        }
      }
      return [...out].sort();
    },
  };
}

/** Apply the org overlay to SCF ids: { kept, excluded: [{ id, reason }] }. `select` keeps only its ids; `exclude` removes. */
export function applyOverlay(ids, overlay) {
  const kept = [];
  const excluded = [];
  const exclusions = new Map((overlay?.exclude ?? []).map((e) => [e.id, e.reason]));
  const select = overlay?.select?.length ? new Set(overlay.select) : null;
  for (const id of ids) {
    if (exclusions.has(id)) excluded.push({ id, reason: `org overlay: ${exclusions.get(id)}` });
    else if (select && !select.has(id)) excluded.push({ id, reason: 'not selected by the org overlay' });
    else kept.push(id);
  }
  return { kept, excluded };
}
