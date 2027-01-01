// One project folder serves both CLIs (ADR-036). What brief2app generates is written to both CLIs' folders when it is
// written (lib/core/profiles/profile-write.mjs). This module covers what people and agents add by hand to one CLI's folder: an agent,
// a slash command or a skill that only one CLI can see. It mirrors each to the other CLI's folder, converting the format
// (lib/runtime/*-mirror.mjs), and runs at every session start in both runtimes (lib/core/profiles/agent-sync.mjs sessionStart).
//
// The rules, all fail closed:
// - a copy carries a provenance line naming its source file; a file with that line is never itself a source;
// - a copy a person edited is never overwritten (the conflict is reported when its source changed too), and the source of
//   a copy is never written to;
// - deleting the source removes its copy only while the copy is unedited;
// - a file the other CLI would run with wider rights or another meaning is not converted, and the reason is reported;
// - a file brief2app generated (a provenance line of another kind, or the opencode install's manifest) is left to
//   its own refresh, and a file that is in both folders and is nobody's copy is reported, never touched.
// Skills are the one thing opencode already reads from Claude Code's folder, so they are mirrored only the other way.
// The instruction files are never written: a CLAUDE.md that does not import AGENTS.md is reported.
// Neutral: the folders, formats and what each CLI reads come from the adapters (lib/runtime/).
import fs from 'node:fs';
import path from 'node:path';
import * as prov from '../profiles/agent-provenance.mjs';
import { atomicWrite } from '../../util/fsutil.mjs';
import { hosts } from '../../hosts/index.mjs';

const KINDS = Object.freeze([{ kind: 'agent', folder: 'agents' }, { kind: 'command', folder: 'commands' }, { kind: 'skill', folder: 'skills' }]);
const CONVERTER_FILES = ['lib/core/setup/runtimes-sync.mjs', 'lib/hosts/claude-code/mirror.mjs', 'lib/hosts/shared/mirror-text.mjs', 'lib/hosts/opencode/mirror.mjs', 'lib/hosts/opencode/profile.mjs'];
const SKILL_FILE = 'SKILL.md';
const NAME = /^\w[\w.-]*$/;
const IMPORTS_AGENTS = /^\s*@(?:\.\/)?AGENTS\.md\s*$/m;

const posix = (p) => p.split(path.sep).join('/');

/** Every regular file under `dir` as `[relative path, bytes, mode]`; `null` when something else (a link, a socket) is in the way. */
function walk(dir, base = dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) {
      const inner = walk(abs, base);
      if (!inner) return null;
      out.push(...inner);
    } else if (e.isFile()) out.push([posix(path.relative(base, abs)), fs.readFileSync(abs), fs.statSync(abs).mode & 0o777]);
    else return null;
  }
  return out;
}

/** Hash of a skill folder's files other than SKILL.md (what a stamped SKILL.md cannot carry itself). */
const restHash = (files) => prov.hash(files.filter(([rel]) => rel !== SKILL_FILE).map(([rel, data]) => [rel, prov.hash(data)]));

/** `{ id, file, text, dir?, single? }` of each agent, command or skill of one folder. */
function collect(dir, kind) {
  const found = [];
  if (!fs.existsSync(dir)) return found;
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, e.name);
    if (kind === 'skill' && e.isDirectory() && fs.existsSync(path.join(file, SKILL_FILE))) {
      found.push({ id: e.name, file: path.join(file, SKILL_FILE), dir: file, text: fs.readFileSync(path.join(file, SKILL_FILE), 'utf8') });
    } else if (e.isFile() && e.name.endsWith('.md')) {
      found.push({ id: e.name.slice(0, -3), file, text: fs.readFileSync(file, 'utf8'), ...(kind === 'skill' ? { single: true } : {}) });
    }
  }
  return found;
}

/** What a skill's copy is made of (its files), or the reason it cannot be copied. */
function skillParts(s) {
  if (s.single) return { refuse: 'a single-file skill has no folder to copy: move it to <name>/SKILL.md, which both CLIs read' };
  if (!s.text.startsWith('---\n')) return { refuse: 'SKILL.md has no frontmatter' };
  const files = walk(s.dir);
  return files ? { files } : { refuse: 'the skill folder holds a link or another file that is not a regular file' };
}

/**
 * Mirror what one CLI's folders hold and the other's lacks. `dryRun` only reports. Returns `{ dryRun, created, updated,
 * removed, kept, conflicts, skipped }`, each a list of `{ file, from?, reason? }` with paths relative to `root`:
 * `conflicts` need a person (reported in the PR digest), `skipped` are files that were not mirrored and why, `kept` are
 * copies a person edited and so left alone. `models` and `tiers` (the org's agents.models and agents.tiers) go into the
 * converted agents' model.
 */
export function sync({ root, env = process.env, dryRun = false, models, tiers } = {}) {
  const hs = hosts(env);
  const rel = (f) => posix(path.relative(root, f));
  const result = { dryRun, created: [], updated: [], removed: [], kept: [], conflicts: [], skipped: [] };
  const converter = prov.hashPaths(CONVERTER_FILES);
  const entities = new Map();
  const all = [];
  for (const h of hs) {
    const layout = h.layout(root);
    const managed = h.managedFiles(root);
    for (const { kind, folder } of KINDS) {
      for (const e of collect(layout[folder], kind)) {
        const record = prov.read(e.text);
        const cls = record?.kind === prov.MIRROR_KIND ? 'mirror' : record || managed.has(e.file) ? 'managed' : 'source';
        const entity = { ...e, host: h, kind, folder, record, cls };
        entities.set(`${h.id}|${kind}|${e.id}`, entity);
        all.push(entity);
      }
    }
  }
  const pairs = new Set();

  const wantedFor = (s, o) => {
    if (!NAME.test(s.id)) return { refuse: `the name "${s.id}" cannot be mirrored` };
    if (s.kind === 'skill') {
      const parts = skillParts(s);
      return parts.refuse ? parts : { parts, text: s.text, dropped: [], sources: { source: prov.hash([s.text, restHash(parts.files)]), converter } };
    }
    const c = o.importFile(s.kind, s.text, { name: s.id, models, tiers });
    return c.refuse ? c : { text: c.text, dropped: c.dropped, sources: { source: prov.hash(s.text), inputs: prov.hash({ models: models?.[s.id] ?? null, tiers: tiers ?? null }), converter } };
  };

  const stamped = (s, w) => {
    const record = { kind: prov.MIRROR_KIND, role: s.id, ref: { what: s.kind, from: s.host.id, source: rel(s.file) }, sources: w.sources };
    return prov.stamp(w.text, record, s.kind === 'skill' ? { canon: (t) => `${t}\n${restHash(w.parts.files)}` } : {});
  };

  const writeCopy = (s, w, targetDir, targetFile) => {
    if (dryRun) return;
    const text = stamped(s, w);
    if (s.kind !== 'skill') { atomicWrite(targetFile, text); return; }
    const keep = new Set(w.parts.files.map(([r]) => r));
    if (fs.existsSync(targetDir)) for (const [r] of walk(targetDir) ?? []) if (!keep.has(r)) fs.rmSync(path.join(targetDir, ...r.split('/')));
    for (const [r, data, mode] of w.parts.files) {
      const dest = path.join(targetDir, ...r.split('/'));
      atomicWrite(dest, r === SKILL_FILE ? text : data);
      fs.chmodSync(dest, mode);
    }
  };

  const removeCopy = (c) => {
    if (dryRun) return;
    if (c.kind === 'skill') fs.rmSync(c.dir, { recursive: true });
    else fs.rmSync(c.file);
  };

  const editedCopy = (c) => {
    if (c.kind !== 'skill') return prov.contentHash(c.text) !== c.record.content;
    const files = walk(c.dir);
    return !files || prov.contentHash(c.text, (t) => `${t}\n${restHash(files)}`) !== c.record.content;
  };

  for (const s of all.filter((e) => e.cls === 'source')) {
    for (const o of hs.filter((h) => h.id !== s.host.id)) {
      if (s.kind === 'skill' && o.alsoReads().some((r) => r.host === s.host.id && r.kind === 'skills')) continue;
      const olayout = o.layout(root);
      const targetDir = s.kind === 'skill' ? path.join(olayout.skills, s.id) : null;
      const targetFile = targetDir ? path.join(targetDir, SKILL_FILE) : path.join(olayout[s.folder], `${s.id}.md`);
      const where = targetDir ?? targetFile;
      const existing = entities.get(`${o.id}|${s.kind}|${s.id}`);
      const item = (extra = {}) => ({ file: rel(where), from: rel(s.file), ...extra });
      if (existing?.cls === 'managed') continue;
      if (existing?.cls === 'source') {
        const key = [existing.file, s.file].sort().join('\0');
        if (!pairs.has(key)) {
          pairs.add(key);
          result.conflicts.push({ file: rel(existing.file), from: rel(s.file), reason: `${rel(s.file)} and ${rel(existing.file)} both exist and neither is a copy of the other: delete one and "brief2app runtimes sync" mirrors the other` });
        }
        continue;
      }
      const w = wantedFor(s, o);
      if (!existing) {
        if (fs.existsSync(where)) { result.conflicts.push(item({ reason: `${rel(where)} exists and is not a ${s.kind} file brief2app can read: move it away, then "brief2app runtimes sync" mirrors ${rel(s.file)}` })); continue; }
        if (w.refuse) { result.skipped.push(item({ reason: w.refuse })); continue; }
        writeCopy(s, w, targetDir, targetFile);
        result.created.push(item(w.dropped?.length ? { dropped: w.dropped } : {}));
        continue;
      }
      if (existing.record.ref?.source !== rel(s.file) || existing.record.ref?.from !== s.host.id) {
        result.conflicts.push(item({ reason: `${rel(where)} is a copy of ${existing.record.ref?.source}, not of ${rel(s.file)}: rename one of the two` }));
        continue;
      }
      const edited = editedCopy(existing);
      if (w.refuse) {
        if (edited) result.conflicts.push(item({ reason: `${rel(s.file)} can no longer be mirrored (${w.refuse}) and ${rel(where)} was edited, so it stays: delete it to stop using the old version` }));
        else { removeCopy(existing); result.removed.push(item({ reason: `${rel(s.file)} can no longer be mirrored: ${w.refuse}` })); }
        continue;
      }
      const changed = prov.changedSources(existing.record.sources, w.sources).length > 0;
      if (!changed) { if (edited) result.kept.push(item({ reason: 'edited by hand; the source did not change' })); continue; }
      if (edited) { result.conflicts.push(item({ reason: `${rel(s.file)} changed and ${rel(where)} was edited by hand: delete the copy to take the new version, or keep yours` })); continue; }
      writeCopy(s, w, targetDir, targetFile);
      result.updated.push(item());
    }
  }

  for (const c of all.filter((e) => e.cls === 'mirror')) {
    const source = path.join(root, ...String(c.record.ref?.source ?? '').split('/'));
    if (fs.existsSync(source) && [...entities.values()].find((e) => e.file === source)?.cls === 'source') continue;
    const item = (extra) => ({ file: rel(c.kind === 'skill' ? c.dir : c.file), from: String(c.record.ref?.source), ...extra });
    if (editedCopy(c)) result.kept.push(item({ reason: 'its source is gone, but the copy was edited by hand' }));
    else { removeCopy(c); result.removed.push(item({ reason: 'its source is gone' })); }
  }

  const layouts = hs.map((h) => h.layout(root));
  const files = layouts.flatMap((l) => l.instructions);
  const agentsFile = files.find((f) => path.basename(f) === 'AGENTS.md' && fs.existsSync(f));
  const own = files.filter((f) => path.basename(f) !== 'AGENTS.md' && fs.existsSync(f));
  const personal = layouts.flatMap((l) => l.personalInstructions).filter((f) => fs.existsSync(f));
  const imports = (f) => { try { return fs.realpathSync(f) === fs.realpathSync(agentsFile) || IMPORTS_AGENTS.test(fs.readFileSync(f, 'utf8')); } catch { return false; } };
  if (agentsFile && (own.length || personal.length) && !own.some(imports)) {
    const first = own[0] ?? personal[0];
    result.conflicts.push({ file: rel(first), from: rel(agentsFile), reason: `${rel(first)} and ${rel(agentsFile)} both guide the agents but ${rel(first)} does not import it, so each CLI reads a different file: add the line "@AGENTS.md" to ${rel(own[0] ?? first)}` });
  }
  return result;
}

/** The lines `status` and the session start print: what changed, what was not mirrored and why, and what needs a person. */
export function summary(r) {
  const lines = [];
  const files = (list) => list.map((x) => x.file).slice(0, 6).join(', ');
  const verb = (past, would) => (r.dryRun ? would : past);
  if (r.created.length) lines.push(`runtimes: ${verb('mirrored', 'would mirror')} ${r.created.length} file${r.created.length === 1 ? '' : 's'} for the other CLI (${files(r.created)})`);
  if (r.updated.length) lines.push(`runtimes: ${verb('updated', 'would update')} ${r.updated.length} mirrored file${r.updated.length === 1 ? '' : 's'} (${files(r.updated)})`);
  if (r.removed.length) lines.push(`runtimes: ${verb('removed', 'would remove')} ${r.removed.length} mirrored file${r.removed.length === 1 ? '' : 's'} (${files(r.removed)})`);
  for (const x of r.skipped) lines.push(`runtimes: not mirrored: ${x.from} (${x.reason})`);
  for (const x of r.conflicts) lines.push(`runtimes: ${x.reason}`);
  return lines;
}

/** Only the lines that need a person (the PR digest's WARN): conflicts. Never throws. */
export function warningLines(opts) {
  try {
    return sync({ ...opts, dryRun: true }).conflicts.map((x) => `runtimes: ${x.reason}`);
  } catch (err) {
    return [`runtimes: could not check the other CLI's files: ${err.message}`];
  }
}

/** The session start of either runtime: mirror (unless `write: false`) and return the lines to print. Never throws. */
export function sessionStart({ write = true, ...opts } = {}) {
  try {
    return { warnings: summary(sync({ ...opts, dryRun: !write })) };
  } catch (err) {
    return { warnings: [`runtimes: could not mirror the other CLI's files: ${err.message}`] };
  }
}
