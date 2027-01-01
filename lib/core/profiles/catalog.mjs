// Discover + validate agent profiles (native subagent frontmatter + x-brief2app block).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PLUGIN_ROOT } from '../setup/deps.mjs';
import { MAX_AGENT_NAME, parseFrontmatter } from '../../util/frontmatter.mjs';
import { validate } from '../../util/validate.mjs';
import { managedDir, parseRef, cacheDir } from '../config/resolve.mjs';
import { detectCredentials } from '../delivery/gh-auth.mjs';
import { sha256, atomicWrite } from '../../util/fsutil.mjs';
import * as prov from './agent-provenance.mjs';
import { agentProfileDirs, foreignProfileFormat } from '../../runtime/index.mjs';

// Native subagent frontmatter fields (code.claude.com/docs/en/sub-agents, Dec 2026).
export const NATIVE_FIELDS = new Set([
  'name', 'description', 'tools', 'disallowedTools', 'model', 'effort', 'maxTurns', 'isolation',
  'omitClaudeMd', 'skills', 'memory', 'color', 'background', 'autoCompactWindow', 'experimental',
  'permissionMode', 'hooks', 'mcpServers', 'initialPrompt',
]);
export const IGNORED_IN_PLUGINS = ['hooks', 'mcpServers', 'permissionMode', 'initialPrompt'];
export const KNOWN_TOOLS = new Set([
  'Read', 'Write', 'Edit', 'MultiEdit', 'Glob', 'Grep', 'Bash', 'WebSearch', 'WebFetch', 'NotebookEdit',
  'Agent', 'Skill', 'TodoWrite', 'AskUserQuestion', 'LSP',
]);
export const MAX_DESCRIPTION = 300;

export { parseFrontmatter };

function toolName(entry) {
  return entry.trim().replace(/\(.*\)$/, '');
}

/** Errors (and, into `warnings`, notes) for the native Claude Code frontmatter fields of a profile. */
function claudeFieldErrors(fm, file, { plugin, warnings }) {
  const errors = [];
  for (const k of Object.keys(fm)) {
    if (k === 'x-brief2app') continue;
    if (!NATIVE_FIELDS.has(k)) errors.push(`${file}: unknown frontmatter key "${k}" (Claude Code ignores it silently)`);
    if (plugin && IGNORED_IN_PLUGINS.includes(k)) warnings.push(`${file}: "${k}" is ignored for plugin subagents`);
  }
  const tools = typeof fm.tools === 'string' ? fm.tools.split(',') : fm.tools ?? [];
  if (!Array.isArray(tools)) errors.push(`${file}: tools must be a comma-separated string or a list`);
  else for (const t of tools) {
    if (typeof t !== 'string') errors.push(`${file}: tool entries must be strings, got ${JSON.stringify(t)}`);
    else if (!KNOWN_TOOLS.has(toolName(t))) errors.push(`${file}: unknown tool "${t.trim()}"`);
  }
  if (fm.model && !/^(opus|sonnet|haiku|fable|inherit|claude-[a-z0-9-]+)$/.test(fm.model)) errors.push(`${file}: unknown model "${fm.model}"`);
  if (fm.isolation && fm.isolation !== 'worktree') errors.push(`${file}: isolation must be "worktree"`);
  return errors;
}

/** Validate one profile file's content. Returns {profile, errors, warnings}. */
export function checkProfile(text, file, { plugin = true } = {}) {
  const errors = [];
  const warnings = [];
  let fm, body;
  try {
    ({ frontmatter: fm, body } = parseFrontmatter(text, file));
  } catch (err) {
    return { profile: null, errors: [err.message], warnings };
  }
  if (!fm.name || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(fm.name)) errors.push(`${file}: name must be kebab-case`);
  else if (fm.name.length > MAX_AGENT_NAME) errors.push(`${file}: name longer than ${MAX_AGENT_NAME} chars`);
  if (!fm.description) errors.push(`${file}: description is required`);
  else if (fm.description.length > MAX_DESCRIPTION) errors.push(`${file}: description longer than ${MAX_DESCRIPTION} chars`);
  const foreign = foreignProfileFormat(fm);
  if (foreign) errors.push(...foreign.check(fm, file));
  else errors.push(...claudeFieldErrors(fm, file, { plugin, warnings }));
  const x = fm['x-brief2app'];
  if (!x) {
    errors.push(`${file}: missing x-brief2app block`);
  } else {
    const { valid, errors: e } = validate('agent-profile.schema.json', x);
    if (!valid) errors.push(...e.map((msg) => `${file}: x-brief2app${msg.startsWith('(root)') ? msg.slice(6) : ` ${msg}`}`));
    else if (x.role !== fm.name) errors.push(`${file}: x-brief2app.role "${x.role}" must equal name "${fm.name}"`);
  }
  if (!body.trim()) errors.push(`${file}: empty system prompt body`);
  return { profile: errors.length ? null : { name: fm.name, file, frontmatter: fm, x }, errors, warnings };
}

function listMd(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listMd(p));
    else if (e.name.endsWith('.md')) out.push(p);
  }
  return out.sort();
}

/** Fetch a github: profile directory into the cache. Returns local dir. */
export async function fetchProfileDir(rawRef, { projectRoot, fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const ref = parseRef(rawRef, projectRoot);
  if (ref.kind === 'local') return ref.path;
  if (ref.kind !== 'github') throw new Error(`extensions.agentProfiles supports local paths and github: refs, got ${rawRef}`);
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'brief2app' };
  const creds = detectCredentials({ env });
  if (creds.token) headers.Authorization = `Bearer ${creds.token}`;
  // Credentialed snapshots are partitioned by token, so one identity never reads another's cached copy.
  const dest = path.join(cacheDir(), '..', 'profiles', sha256(`${ref.raw}\n${creds.token ? sha256(creds.token) : ''}`));
  const stage = `${dest}.${process.pid}.${Date.now()}.tmp`;
  const q = ref.ref ? `?ref=${encodeURIComponent(ref.ref)}` : '';
  const base = `https://api.github.com/repos/${ref.owner}/${ref.repo}/contents/`;
  let authFailed = false;
  try {
    const res = await fetchImpl(`${base}${ref.path}${q}`, { headers, signal: AbortSignal.timeout(10_000) });
    authFailed = res.status === 401 || res.status === 403;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const listing = await res.json();
    if (!Array.isArray(listing)) throw new Error('ref is not a directory');
    for (const f of listing.filter((x) => x.type === 'file' && x.name.endsWith('.md'))) {
      const r = await fetchImpl(`${base}${f.path}${q}`, { headers: { ...headers, Accept: 'application/vnd.github.raw' }, signal: AbortSignal.timeout(10_000) });
      authFailed = r.status === 401 || r.status === 403;
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${f.path}`);
      atomicWrite(path.join(stage, path.basename(f.name)), await r.text());
    }
    // Publish the complete snapshot: swap staged dir in, then drop the old one.
    fs.mkdirSync(stage, { recursive: true });
    const old = `${stage}.old`;
    if (fs.existsSync(dest)) fs.renameSync(dest, old);
    fs.renameSync(stage, dest);
    fs.rmSync(old, { recursive: true, force: true });
    return dest;
  } catch (err) {
    fs.rmSync(stage, { recursive: true, force: true });
    if (!authFailed && fs.existsSync(dest)) return dest; // last good copy (not when access was denied)
    throw new Error(`Cannot fetch agent profiles ${rawRef}: ${err.message}`, { cause: err });
  }
}

/**
 * Discover profiles. On a name clash the earlier location wins:
 * managed, org extensions, project, user, built-in. Managed, project and user profiles are read from the
 * runtime adapter's profile dirs (the active runtime's first; see agentProfileDirs).
 */
export function discover({ projectRoot, extensionDir, home = os.homedir(), includeUser = true, env = process.env } = {}) {
  const under = (origin, base) => (base ? agentProfileDirs(base, env).map((dir) => [origin, dir]) : []);
  const locations = [
    ...under('managed', managedDir()),
    ['org-extension', extensionDir],
    ...under('project', projectRoot),
    ...under('user', includeUser && home),
    ['built-in', path.join(PLUGIN_ROOT, 'agents')],
  ];
  const profiles = {};
  const warnings = [];
  const errors = [];
  for (const [origin, dir] of locations) {
    for (const file of listMd(dir)) {
      const text = fs.readFileSync(file, 'utf8');
      // Non-brief2app agents in shared dirs are fine: skip silently.
      if (origin !== 'built-in' && !/^x-brief2app:/m.test(text)) continue;
      const { profile, errors: e, warnings: w } = checkProfile(text, file, { plugin: origin === 'built-in' });
      warnings.push(...w);
      if (!profile) {
        (origin === 'built-in' ? errors : warnings).push(...e);
        continue;
      }
      const pair = prov.read(text);
      const first = profiles[profile.name];
      if (first && pair && first.origin === origin && first.pair?.kind === pair.kind && prov.canonicalJson([first.pair.ref, first.pair.sources]) === prov.canonicalJson([pair.ref, pair.sources])) continue; // the same generated profile in the other CLI's folder
      if (first) {
        warnings.push(`${file}: role "${profile.name}" shadowed by ${profiles[profile.name].origin} profile`);
        continue;
      }
      profiles[profile.name] = { ...profile, origin, pair };
    }
  }
  return { profiles, warnings, errors };
}
