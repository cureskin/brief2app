// The repos and links of a project as a proposal for the org config (`projects.<name>.repos` and `.links`). brief2app
// never pushes: a local org file is changed in place only after G0 is approved and only if it is still the file the
// proposal was made against; a `github:` org config gets a proposal file and instructions for its owner.
// Like the self-improvement proposals (lib/core/improve/improve.mjs), and shown at G0 as a diff.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadDep } from '../setup/deps.mjs';
import { atomicWrite, readJsonIfExists, writeJson, sha256 } from '../../util/fsutil.mjs';
import { parseYamlSafe, validateLayer } from '../config/resolve.mjs';
import { orgTarget, checkEnv } from './improve.mjs';
import { findSecrets } from './redact.mjs';
import * as pp from '../project/project-profile.mjs';

export const PROPOSAL_FILE = 'org-proposal.json';
const orgDir = (root, project) => pp.onboardingDir(root, project);

/** A unified diff of two texts (git's, so it reads like every other diff in a review). */
function unifiedDiff(before, after, name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-orgdiff-'));
  try {
    fs.mkdirSync(path.join(dir, 'a'));
    fs.mkdirSync(path.join(dir, 'b'));
    fs.writeFileSync(path.join(dir, 'a', name), before);
    fs.writeFileSync(path.join(dir, 'b', name), after);
    try {
      execFileSync('git', ['diff', '--no-index', '--no-color', `a/${name}`, `b/${name}`], { cwd: dir, env: checkEnv(process.env, os.devNull), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return '';
    } catch (err) {
      return String(err.stdout || ''); // exit 1: the files differ
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const flowList = (YAML, items) => `[${items.map((x) => YAML.stringify(x).trim()).join(', ')}]`;

/** Lines of the `links` sequence, each prefixed with `indent` (the first one with `first`). */
const linkLines = (YAML, links, indent, first) => YAML.stringify(links).trimEnd().split('\n').map((l, i) => `${i ? indent : first}${l}`).join('\n');

/** Offset of the end of the line that holds the last character of a node (where a new line is appended). */
const lineEndAfter = (text, node) => {
  const at = text.indexOf('\n', node.range[1] - 1);
  return at < 0 ? text.length : at;
};

const columnOf = (text, offset) => offset - (text.lastIndexOf('\n', offset - 1) + 1);

/**
 * Edit the org config text in place of a re-serialisation, so the diff holds only the project's lines: a key that
 * already says the same is untouched, a changed `repos` or `links` is replaced where it stands, a missing one is
 * appended to the project block. Returns null when the file is shaped in a way this cannot edit safely (no block
 * `projects` map, an empty or flow project), and the caller serialises the whole document instead.
 */
/**
 * Why the project's lines cannot be edited on their own: a value of the project carries a YAML anchor, so another
 * project may read it through an alias, and changing it would change that project too. Null when nothing is shared.
 */
function sharedAnchor(YAML, doc, project) {
  const pm = doc.getIn(['projects', project], true);
  if (!YAML.isNode(pm)) return null;
  let anchor = null;
  YAML.visit(pm, { Node: (_key, node) => { if (node.anchor && !anchor) anchor = node.anchor; } });
  return anchor ? `projects.${project} defines the YAML anchor &${anchor}, which other projects may read through an alias` : null;
}

function editInPlace(YAML, text, doc, { project, repos, links }) {
  const projects = doc.get('projects', true);
  if (!YAML.isMap(projects) || projects.flow) return null;
  const pm = projects.get(project, true);
  const current = doc.toJS().projects?.[project];
  const value = { repos, ...(links.length ? { links } : {}) };
  if (pm === undefined) {
    const ind = ' '.repeat(columnOf(text, projects.items[0].key.range[0]));
    const body = [`${ind}${project}:`, `${ind}  repos: ${flowList(YAML, repos)}`, ...(links.length ? [`${ind}  links:`, linkLines(YAML, links, `${ind}    `, `${ind}    `)] : [])].join('\n');
    const at = lineEndAfter(text, projects);
    return `${text.slice(0, at)}\n${body}${text.slice(at)}`;
  }
  if (!YAML.isMap(pm) || pm.flow || !pm.items.length) return null;
  const ind = ' '.repeat(columnOf(text, pm.items[0].key.range[0]));
  const edits = [];
  const append = [];
  for (const [key, v] of Object.entries(value)) {
    const pair = pm.items.find((p) => p.key?.value === key);
    const same = pair && JSON.stringify(current?.[key]) === JSON.stringify(v);
    if (same) continue;
    if (!pair) append.push(key === 'repos' ? `${ind}repos: ${flowList(YAML, v)}` : `${ind}links:\n${linkLines(YAML, v, `${ind}  `, `${ind}  `)}`);
    else if (!pair.value?.range) return null;
    else edits.push({ at: pair.value.range[0], to: text[pair.value.range[1] - 1] === '\n' ? pair.value.range[1] - 1 : pair.value.range[1], text: key === 'repos' ? flowList(YAML, v) : linkLines(YAML, v, ' '.repeat(columnOf(text, pair.value.range[0])), '') });
  }
  if (!('links' in value) && pm.items.some((p) => p.key?.value === 'links')) return null;
  let next = text;
  for (const e of edits.sort((a, b) => b.at - a.at)) next = `${next.slice(0, e.at)}${e.text}${next.slice(e.to)}`;
  if (append.length) {
    const shift = edits.reduce((n, e) => n + e.text.length - (e.to - e.at), 0);
    const at = lineEndAfter(next, { range: [0, pm.range[1] + shift] });
    next = `${next.slice(0, at)}\n${append.join('\n')}${next.slice(at)}`;
  }
  return next;
}

/**
 * The org config text with `projects.<project>.repos` and `.links` set (every other key, comment and line kept), and the
 * snippet alone. `text` null: no org config file to change, only the snippet is made.
 */
export function proposeText({ text, project, repos, links }) {
  const YAML = loadDep('yaml');
  const value = { repos, ...(links.length ? { links } : {}) };
  const snippet = YAML.stringify({ projects: { [project]: value } });
  if (text === null) return { snippet, next: null };
  const doc = YAML.parseDocument(text);
  if (doc.errors.length) throw new Error(`the org config does not parse: ${doc.errors[0].message}`);
  const shared = sharedAnchor(YAML, doc, project);
  if (shared) return { snippet, next: null, manual: shared };
  let next = editInPlace(YAML, text, doc, { project, repos, links });
  if (next === null) {
    doc.setIn(['projects', project, 'repos'], doc.createNode(repos));
    if (links.length) doc.setIn(['projects', project, 'links'], doc.createNode(links));
    else if (doc.hasIn(['projects', project, 'links'])) doc.deleteIn(['projects', project, 'links']);
    next = doc.toString({ flowCollectionPadding: false });
  }
  validateLayer(parseYamlSafe(next, 'proposed org config'), 'proposed org config');
  return { snippet, next };
}

/**
 * The proposal of a project: where its org config is (the file the onboarding loaded), what would change and the
 * files written into the onboarding folder (`org-config.proposal.yaml`, `.diff`, `org-proposal.json`). Never writes the org config.
 * `sources`: the effective config's sources.
 */
export function prepareProposal(root, { project, repos, links, sources }) {
  const target = orgTarget(sources ?? [], root);
  const base = { project, repos, links, createdAt: new Date().toISOString() };
  const dir = orgDir(root, project);
  const proposalFile = path.join(dir, 'org-config.proposal.yaml');
  const diffFile = path.join(dir, 'org-config.proposal.diff');
  let record;
  let body;
  let diff;
  if (target.kind === 'local' && fs.existsSync(target.path)) {
    const before = fs.readFileSync(target.path, 'utf8');
    const { next, snippet, manual } = proposeText({ text: before, project, repos, links });
    if (manual) {
      body = snippet;
      diff = snippet.split('\n').filter(Boolean).map((l) => `+${l}`).join('\n');
      record = { ...base, kind: 'local', file: target.path, beforeSha256: sha256(before), changed: true, manual,
        instructions: `${target.path} is not edited: ${manual}. Merge the projects.${project} block of ${proposalFile} into it yourself, detaching the values from the anchor` };
    } else {
      diff = next === before ? '' : unifiedDiff(before, next, path.basename(target.path));
      body = next;
      record = { ...base, kind: 'local', file: target.path, beforeSha256: sha256(before), changed: next !== before,
        instructions: next === before ? 'the org config already lists these repos and links: nothing to change' : `after G0 is approved, ${target.path} is updated in place (brief2app never pushes: commit and push it yourself)` };
    }
  } else {
    const { snippet } = proposeText({ text: null, project, repos, links });
    body = snippet;
    const where = target.kind === 'github' ? `${target.owner}/${target.repo}/${target.path}${target.ref ? `@${target.ref}` : ''}` : null;
    record = { ...base, kind: target.kind === 'github' ? 'github' : 'none', ...(where ? { ref: where } : {}), changed: true,
      instructions: where
        ? `brief2app never pushes. Merge the projects.${project} block of ${proposalFile} into ${target.path} of github.com/${target.owner}/${target.repo}${target.ref ? ` (ref ${target.ref})` : ''} and open a pull request there`
        : `no org config file is loaded here (${target.reason ?? 'none'}): give ${proposalFile} to the owner of the org config, to merge its projects.${project} block` };
    diff = snippet.split('\n').filter(Boolean).map((l) => `+${l}`).join('\n');
  }
  if (findSecrets(body).length) throw new Error('secrets detected in the proposed org config; refused');
  atomicWrite(proposalFile, body);
  atomicWrite(diffFile, diff);
  writeJson(path.join(dir, PROPOSAL_FILE), record);
  return { ...record, proposalFile, diffFile, diff };
}

/**
 * Identity of the proposal as G0 showed it: its text and its record (target file, the digest of the file it was made
 * against). The gate stores it with the pending approval and the approval checks it, so what is written to the org
 * config is what the human saw. Null when no proposal was prepared.
 */
export function proposalDigest(root, project) {
  const dir = orgDir(root, project);
  const record = readJsonIfExists(path.join(dir, PROPOSAL_FILE));
  if (!record) return null;
  const file = path.join(dir, 'org-config.proposal.yaml');
  return sha256(JSON.stringify({ file: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null, kind: record.kind, target: record.file ?? record.ref ?? null, beforeSha256: record.beforeSha256 ?? null, changed: record.changed, repos: record.repos, links: record.links }));
}

/**
 * After G0 is approved: a local org config is updated in place, but only when it is still the file the proposal was
 * made against. Anything else (github:, https, pinned, none, changed since) is reported with what to do. Never pushes.
 */
export function applyProposal(root, project) {
  const dir = orgDir(root, project);
  const record = readJsonIfExists(path.join(dir, PROPOSAL_FILE));
  if (!record) return { status: 'none', note: 'no org config proposal was prepared' };
  const proposalFile = path.join(dir, 'org-config.proposal.yaml');
  if (record.kind !== 'local' || record.manual) return { status: 'proposal', proposalFile, instructions: record.instructions };
  if (!record.changed) return { status: 'unchanged', file: record.file, note: record.instructions };
  const current = fs.readFileSync(record.file, 'utf8');
  if (sha256(current) !== record.beforeSha256) {
    return { status: 'stale', file: record.file, proposalFile, instructions: `${record.file} changed since the proposal was made: run "onboard org-config ${project}" to prepare it again, then merge it` };
  }
  atomicWrite(record.file, fs.readFileSync(proposalFile, 'utf8'));
  return { status: 'updated', file: record.file, note: 'brief2app never pushes: commit and push the org config yourself' };
}
