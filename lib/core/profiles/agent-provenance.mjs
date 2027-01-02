// Provenance of generated agent profiles (ADR-034): one YAML comment line in the frontmatter, `# brief2app-provenance: {json}`.
// A comment is the one place every runtime tolerates: Claude Code rejects no key it does not know, but opencode logs a
// warning per unknown key, and neither reads a comment. The record says which plugin version generated the file, from
// which sources (the base profile, the generator code, the generator's inputs) and the hash of what was written, so
// `brief2app agents status` can tell a stale file (a source changed) from a hand-edited one (the file's hash differs)
// with hashes only. Neutral: nothing here names a runtime.
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT, pluginVersion } from '../setup/deps.mjs';
import { sha256 } from '../../util/fsutil.mjs';

export const PROVENANCE_PREFIX = '# brief2app-provenance: ';
export const RECORD_VERSION = 1;
/** The kind of a file the runtime mirror wrote (lib/core/setup/runtimes-sync.mjs, ADR-036): a copy of a file in the other CLI's folder. */
export const MIRROR_KIND = 'mirror';

/** JSON with sorted keys, so equal data always hashes the same. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** The first 16 hex characters of the sha256 of a string, a buffer or (canonical JSON of) any other value. */
export const hash = (data) => sha256(typeof data === 'string' || Buffer.isBuffer(data) ? data : canonicalJson(data)).slice(0, 16);

function filesUnder(abs) {
  const st = fs.statSync(abs, { throwIfNoEntry: false });
  if (!st) return [];
  if (!st.isDirectory()) return [abs];
  return fs.readdirSync(abs).sort().flatMap((n) => filesUnder(path.join(abs, n)));
}

/** One hash over files and folders (paths relative to the plugin root, folders read recursively, a missing path counts as empty). */
export function hashPaths(rels, root = PLUGIN_ROOT) {
  return hash(rels.map((rel) => [rel, filesUnder(path.join(root, rel)).map((f) => [path.relative(root, f), hash(fs.readFileSync(f))])]));
}

/** `text` without its provenance line (exactly the text that was stamped). */
export function strip(text) {
  const fence = text.indexOf('\n---', 3);
  const at = text.indexOf(`\n${PROVENANCE_PREFIX}`);
  if (at < 0 || (fence >= 0 && at > fence)) return text;
  const end = text.indexOf('\n', at + 1);
  return text.slice(0, at + 1) + (end < 0 ? '' : text.slice(end + 1));
}

/** The provenance record of a profile text, or null when it has none or it is not valid JSON. */
export function read(text) {
  const clean = strip(text);
  if (clean === text) return null;
  const line = text.split('\n').find((l) => l.startsWith(PROVENANCE_PREFIX));
  try {
    const record = JSON.parse(line.slice(PROVENANCE_PREFIX.length));
    return record && typeof record === 'object' && typeof record.kind === 'string' ? record : null;
  } catch {
    return null;
  }
}

/**
 * `text` (a finished profile: frontmatter first) with a provenance line after the leading comment lines of its
 * frontmatter. `record` is `{ kind, role, ref, sources }`; the plugin version and the hash of the content (`canon` of the
 * text, where a kind leaves out a part people own) are added. Stamping twice replaces the line.
 */
export function stamp(text, record, { canon = (t) => t, version = pluginVersion() } = {}) {
  const clean = strip(text);
  if (!clean.startsWith('---\n')) throw new Error('a profile must start with a --- frontmatter block');
  let at = 4;
  while (clean.startsWith('#', at)) at = clean.indexOf('\n', at) + 1;
  const line = `${PROVENANCE_PREFIX}${JSON.stringify({ v: RECORD_VERSION, ...record, plugin: version, content: hash(canon(clean)) })}\n`;
  return clean.slice(0, at) + line + clean.slice(at);
}

/** The hash a stamped file has now, to compare with `record.content`. */
export const contentHash = (text, canon = (t) => t) => hash(canon(strip(text)));

/** The names whose hashes differ between two `{ name: hash }` maps (a name only one side has differs). */
export function changedSources(recorded = {}, current = {}) {
  return [...new Set([...Object.keys(recorded), ...Object.keys(current)])].filter((k) => recorded[k] !== current[k]).sort();
}

/** Per kind of generated profile: the plugin files its base profile and its generator code come from. */
export const KIND_FILES = Object.freeze({
  'compliance-agent': { base: ['agents/review/compliance-reviewer.md'], generator: ['lib/core/compliance/compliance.mjs', 'defaults/compliance'] },
  'lane-developer': { base: ['agents/delivery/developer.md'], generator: ['lib/core/profiles/agent-lane.mjs'] },
  'lane-migration-developer': { base: ['agents/delivery/migration-developer.md'], generator: ['lib/core/profiles/agent-lane.mjs'] },
  'onboard-developer': { base: ['agents/delivery/developer.md'], generator: ['lib/core/project/project-profile.mjs'] },
});

/** The hashes a profile of `kind` is generated from now: its base profile, its generator and its `inputs` (any JSON). */
export function sourcesOf(kind, inputs) {
  const files = KIND_FILES[kind];
  return { base: hashPaths(files.base), generator: hashPaths(files.generator), inputs: hash(inputs) };
}
