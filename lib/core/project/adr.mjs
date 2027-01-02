// ADRs as MADR 4.0 Markdown with YAML frontmatter (`paths` names the files a decision governs), one index.md per
// ADR folder for progressive disclosure (an OKF-style bundle: agents read the index, then only the ADRs that
// apply), and the file-to-decision lookup developer briefs use (`adr for-files`).
import fs from 'node:fs';
import path from 'node:path';
import { loadDep } from '../setup/deps.mjs';
import { validate } from '../../util/validate.mjs';
import { pathsOverlap } from '../../util/glob.mjs';

export const ADR_FILE = /^\d{4}-[a-z0-9][a-z0-9-]*\.md$/;
export const INDEX = 'index.md';
export const TEMPLATE = 'templates/adr/madr-4.0.md';
/** MADR 4.0 sections every brief2app ADR keeps (the template's optional ones may be removed). */
export const REQUIRED_SECTIONS = ['## Context and Problem Statement', '## Considered Options', '## Decision Outcome', '### Consequences'];
const INACTIVE = /^(rejected|deprecated|superseded)/;

/** Split YAML frontmatter from the body. Throws on a missing or invalid block. */
export function parseFrontmatter(text, label = 'file') {
  const m = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)([\s\S]*)$/.exec(text);
  if (!m) throw new Error(`${label}: missing YAML frontmatter (--- ... ---)`);
  const YAML = loadDep('yaml');
  const doc = YAML.parseDocument(m[1] ?? '', { schema: 'core', customTags: [], merge: false, maxAliasCount: 20 });
  if (doc.errors.length) throw new Error(`${label}: frontmatter YAML error: ${doc.errors[0].message.split('\n')[0]}`);
  const data = doc.toJS() ?? {};
  if (typeof data !== 'object' || Array.isArray(data)) throw new Error(`${label}: frontmatter must be a mapping`);
  return { data, body: m[2] };
}

const titleOf = (body) => /^#\s+(.+)$/m.exec(body)?.[1]?.trim() ?? null;

/** Read every ADR of a folder (NNNN-slug.md). Returns { adrs: [{file, data, title, body}], errors }. */
export function readAdrs(dir) {
  const adrs = [];
  const errors = [];
  if (!fs.existsSync(dir)) return { adrs, errors };
  for (const f of fs.readdirSync(dir).sort()) {
    if (f === INDEX || !f.endsWith('.md')) continue;
    const label = path.join(path.basename(dir), f);
    if (!ADR_FILE.test(f)) { errors.push(`${label}: ADR files are named NNNN-short-title.md`); continue; }
    try {
      const { data, body } = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8'), label);
      adrs.push({ file: f, data, body, title: titleOf(body) });
    } catch (err) { errors.push(err.message); }
  }
  return { adrs, errors };
}

/** The index.md of an ADR folder: OKF-style frontmatter and one row per ADR. Deterministic. */
export function renderIndex(adrs, { title = 'Architecture decision records' } = {}) {
  const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  const rows = adrs.map((a) => `| [${cell(a.data.id)}](${a.file}) | ${cell(a.title)} | ${cell(a.data.status)} | ${cell(a.data.date)} | ${cell((a.data.paths ?? []).map((p) => `\`${p}\``).join(', '))} |`);
  return [
    '---', 'type: index', `title: ${JSON.stringify(title)}`, 'generated: brief2app adr index (edits are overwritten)', '---',
    `# ${title}`, '',
    'Read this index first, then only the ADRs whose paths match the files you change (`brief2app adr for-files`).', '',
    '| ADR | Title | Status | Date | Paths |', '|---|---|---|---|---|', ...rows, '',
  ].join('\n');
}

/** Write index.md for an ADR folder; returns its path and the ADR count. */
export function writeIndex(dir, opts) {
  const { adrs, errors } = readAdrs(dir);
  if (errors.length) throw new Error(`cannot index ${dir}:\n  - ${errors.join('\n  - ')}`);
  const file = path.join(dir, INDEX);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, renderIndex(adrs, opts));
  return { file, adrs: adrs.length };
}

/**
 * Check an ADR folder: valid frontmatter (adr-frontmatter.schema.json), a title and the MADR sections, unique ids,
 * and an index.md that matches the ADRs. `source` requires that source (recorded-from-code at onboarding).
 */
export function checkAdrDir(dir, { source } = {}) {
  const { adrs, errors } = readAdrs(dir);
  const label = path.basename(dir);
  const ids = new Map();
  for (const a of adrs) {
    const where = `${label}/${a.file}`;
    errors.push(...validate('adr-frontmatter.schema.json', a.data).errors.map((e) => `${where}: frontmatter ${e}`));
    if (!a.title) errors.push(`${where}: no "# <title>" heading`);
    for (const s of REQUIRED_SECTIONS) if (!a.body.split('\n').some((l) => l.trim() === s)) errors.push(`${where}: missing the MADR section "${s}"`);
    if (source && a.data.source !== source) errors.push(`${where}: an onboarding ADR has source "${source}"`);
    if (ids.has(a.data.id)) errors.push(`${where}: id ${a.data.id} is also used by ${ids.get(a.data.id)}`);
    ids.set(a.data.id, a.file);
  }
  const idx = path.join(dir, INDEX);
  if (adrs.length && !fs.existsSync(idx)) errors.push(`${label}/${INDEX} missing: run "brief2app adr index ${dir}"`);
  else if (adrs.length && fs.readFileSync(idx, 'utf8') !== renderIndex(adrs)) errors.push(`${label}/${INDEX} is out of date: run "brief2app adr index ${dir}"`);
  return errors;
}

/** Split `repo:path` (a repo-qualified path or glob) from a plain one. */
function qualified(p) {
  const m = /^([A-Za-z0-9_.-]+):(.+)$/.exec(p);
  return m ? { repo: m[1], path: m[2] } : { repo: null, path: p };
}

/**
 * ADRs whose `paths` match any of `files` (paths or globs, plain or `repo:path`), across the given folders.
 * A repo-qualified ADR path only matches files of that repo (`repo`, or the file's own prefix). Rejected,
 * deprecated and superseded ADRs are left out unless `all`. Also reads run ADRs (`adr-NNN.json`) with `paths`.
 */
export function adrsForFiles(dirs, files, { repo = null, all = false } = {}) {
  const out = [];
  const errors = [];
  for (const dir of dirs) {
    const { adrs, errors: e } = readAdrs(dir);
    errors.push(...e);
    const entries = adrs.map((a) => ({ id: a.data.id, title: a.title, status: a.data.status, paths: a.data.paths ?? [], file: path.join(dir, a.file) }));
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir).filter((n) => /^adr-.+\.json$/.test(n)).sort()) {
        try {
          const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          if (Array.isArray(j.paths)) entries.push({ id: j.id, title: j.title, status: j.status, paths: j.paths, file: path.join(dir, f) });
        } catch (err) { errors.push(`${f}: ${err.message}`); }
      }
    }
    for (const a of entries) {
      if (!all && INACTIVE.test(String(a.status ?? ''))) continue;
      const matched = [];
      for (const p of a.paths) {
        const ap = qualified(p);
        for (const f of files) {
          const fp = qualified(f);
          const fileRepo = fp.repo ?? repo;
          if (ap.repo && fileRepo && ap.repo !== fileRepo) continue;
          if (ap.repo && !fileRepo) continue;
          if (pathsOverlap(ap.path, fp.path)) matched.push({ path: p, file: f });
        }
      }
      if (matched.length) out.push({ ...a, matched });
    }
  }
  return { adrs: out, errors };
}
