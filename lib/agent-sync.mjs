// Keep generated agents current after a plugin update (ADR-034, docs/AGENT-REFRESH.md). Per-run profiles (`<repo>-developer`,
// `compliance-<domain>`) and, under opencode, the installed agents, skills and commands carry the record of what they
// were generated from. `status` compares that record with the plugin and the run now, with hashes (it renders a profile
// only when a hash differs, to tell a real change from a refactor): up-to-date, stale (with the source that changed),
// hand-edited (the file differs from what was generated), orphaned (its source is gone) or unchecked (it cannot be
// told). `refresh` regenerates the stale ones, never overwrites a hand-edited file without `force` (it writes a `.new`
// beside it), never touches a file it did not generate, and leaves the profile of a running agent alone.
// No LLM and no network here. Neutral: the runtime folders and formats come from the adapters (lib/runtime/).
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT, pluginVersion } from './deps.mjs';
import * as prov from './agent-provenance.mjs';
import * as lane from './agent-lane.mjs';
import * as compliance from './compliance.mjs';
import * as pp from './project-profile.mjs';
import * as st from './state.mjs';
import { readRegistry, registryFile } from './agents-registry.mjs';
import { atomicWrite, readJsonIfExists } from './fsutil.mjs';
import { parseFrontmatter } from './frontmatter.mjs';
import { checkProfile, discover } from './profiles.mjs';
import { writeProfile } from './profile-write.mjs';
import { parseRef, resolveConfig } from './resolve-config.mjs';
import { RUNTIMES, profileTargets, writeTargets } from './runtime/index.mjs';

export const STATUSES = Object.freeze(['up-to-date', 'stale', 'hand-edited', 'orphaned', 'unchecked']);

const SOURCE_TEXT = Object.freeze({ base: 'the base profile changed', generator: 'the generator changed', inputs: 'its inputs changed' });
const RUN_IN_TEXT = /\.brief2app\/runs\/(\d{8}-\d{6}-[a-f0-9]{6})/;
const LEGACY_MARKERS = Object.freeze([
  [pp.DEV_MARKER, 'onboard agents <project>'],
  [compliance.GENERATED_MARKER, 'compliance agents <run>'],
]);

const effectiveOf = (root, run) => readJsonIfExists(path.join(st.runDir(root, run), 'effective-config.json'))?.config ?? null;

/** A lane developer kind (`<repo>-developer` or `<repo>-migration-developer`): rendered again from its "Your repo" section and the lane's base profile. */
function laneKind(laneId) {
  return {
    canon: lane.canon,
    resolve({ record, ctx, text }) {
      const run = record.ref?.run ?? null;
      if (run && !fs.existsSync(st.runDir(ctx.root, run))) return { orphan: `run ${run} is gone` };
      const preamble = lane.preambleOf(text);
      if (preamble === null) return { unchecked: `the "${lane.LANE_HEADING}" heading is gone: the file cannot be split into its repo section and the plugin's developer profile` };
      const config = run ? effectiveOf(ctx.root, run) : null;
      const { description } = parseFrontmatter(text).frontmatter;
      return { config, inputs: lane.inputs({ run, role: record.role, config }), render: () => lane.render({ role: record.role, description, preamble, lane: laneId }) };
    },
  };
}

/** Kinds of generated profile: how a file of the kind is rendered again from what its provenance recorded. */
const KINDS = {
  'compliance-agent': {
    canon: (t) => t,
    resolve({ record, ctx }) {
      const { run } = record.ref ?? {};
      if (!run) return { unchecked: 'the provenance names no run' };
      const dir = st.runDir(ctx.root, run);
      if (!fs.existsSync(dir)) return { orphan: `run ${run} is gone` };
      const art = (n) => readJsonIfExists(path.join(dir, 'artifacts', n));
      const scope = art('compliance-scope.json');
      if (!scope) return { orphan: `compliance-scope.json of run ${run} is gone` };
      if (!scope.agents?.includes(record.role)) return { orphan: `${record.role} has no applicable controls in compliance-scope.json of run ${run}` };
      const [plan, profile] = [art('compliance-plan.json'), art('compliance-profile.json')];
      if (!plan || !profile) return { unchecked: `compliance-plan.json or compliance-profile.json of run ${run} is missing` };
      const config = effectiveOf(ctx.root, run);
      const args = { scope, plan, profile, config, runDir: dir };
      return { config, inputs: compliance.agentInputs({ agent: record.role, ...args }), render: () => compliance.renderAgent({ domain: compliance.domainOf(record.role), ...args }) };
    },
  },
  'lane-developer': laneKind('developer'),
  'lane-migration-developer': laneKind('migration'),
  'onboard-developer': {
    canon: (t) => t,
    resolve({ record, ctx }) {
      const { project, repo, profileDir } = record.ref ?? {};
      if (!project || !repo || !profileDir) return { unchecked: 'the provenance names no project, repo or profile folder' };
      const map = readJsonIfExists(pp.repoMapFile(profileDir, repo));
      if (!map) return { orphan: `${pp.repoMapName(repo)} is gone from ${profileDir}` };
      const config = readJsonIfExists(path.join(pp.onboardingDir(ctx.root, project), 'effective-config.json'))?.config ?? null;
      return { config, inputs: pp.developerInputs({ project, repo, profileDir, config }), render: () => pp.renderDeveloper(map, { project, profileDir, config }) };
    },
  },
};

/**
 * What a run needs to know: the project root, the org config (models, tiers, the profile extension), the plugin
 * version, and `isRunning(role, run)`, from the registries of the given run, the active run and the profile's own run.
 */
export function context({ root, run = null, config = null, env = process.env, version = pluginVersion() }) {
  const runs = [...new Set([run, st.getActiveRun(root)].filter(Boolean))];
  const running = (id) => {
    try { return new Set(Object.values(readRegistry(registryFile(st.runDir(root, id))).agents).map((a) => a.role)); } catch { return new Set(); }
  };
  return { root, env, config, version, runs, isRunning: (role, own) => [...new Set([...runs, own].filter(Boolean))].some((id) => running(id).has(role)) };
}

/** The org config for a session without a run to read it from: the active run's copy, else resolved from caches and files only (never the network). */
export async function loadConfig({ root, run = null, env = process.env }) {
  const id = run ?? st.getActiveRun(root);
  const own = id ? readJsonIfExists(path.join(st.runDir(root, id), 'effective-config.json')) : null;
  if (own?.config) return own.config;
  try {
    return (await resolveConfig({ projectRoot: root, env: { ...env, B2A_CACHE_TTL_MINUTES: '525600' }, fetchImpl: () => Promise.reject(new Error('offline')) })).config;
  } catch {
    return null;
  }
}

/** The generated agent files under `root`, in every runtime folder that exists: `{ file, text, target, record, legacy }`. */
function scan(root, env) {
  const found = [];
  for (const target of profileTargets(root, env)) {
    if (!fs.existsSync(target.dir)) continue;
    for (const name of fs.readdirSync(target.dir).filter((n) => n.endsWith('.md')).sort()) {
      const file = path.join(target.dir, name);
      const text = fs.readFileSync(file, 'utf8');
      const record = prov.read(text);
      if (record?.kind === prov.MIRROR_KIND) continue;
      if (record) { found.push({ file, text, target, role: record.role ?? name.slice(0, -3), record }); continue; }
      const legacy = legacyOf(text, name.slice(0, -3));
      if (legacy) found.push({ file, text, target, role: name.slice(0, -3), legacy });
    }
  }
  return found;
}

/** A profile with no provenance that an older plugin generated: its marker comment, or the lane developer's shape. */
function legacyOf(text, role) {
  const marker = LEGACY_MARKERS.find(([m]) => text.includes(m));
  if (marker) return { kind: null, next: marker[1] };
  if (!/-developer$/.test(role) || lane.preambleOf(text) === null) return null;
  let fm;
  try { fm = parseFrontmatter(text).frontmatter; } catch { return null; }
  return fm['x-brief2app']?.role === role && fm.name === role ? { kind: 'lane-developer' } : null;
}

function evaluate(entry, ctx) {
  const { file, text, target, role } = entry;
  const base = { file, role, runtime: target.id, plugin: entry.record?.plugin ?? null };
  const record = entry.record ?? { kind: entry.legacy.kind, role, ref: { run: text.match(RUN_IN_TEXT)?.[1] ?? ctx.runs[0] ?? null } };
  const kind = KINDS[record.kind];
  if (!kind) {
    return { ...base, kind: record.kind ?? 'unknown', status: 'unchecked', reasons: [entry.legacy?.next ? `older plugin, no provenance: regenerate with "brief2app ${entry.legacy.next}"` : `unknown kind "${record.kind}": written by a newer plugin`], legacy: !!entry.legacy };
  }
  const edited = !entry.legacy && prov.contentHash(text, kind.canon) !== record.content;
  const made = { ...base, kind: record.kind, ref: record.ref, edited, legacy: !!entry.legacy, own: record.ref?.run };
  let r;
  try { r = kind.resolve({ record, ctx, text }); } catch (err) { return { ...made, status: 'unchecked', reasons: [err.message] }; }
  if (r.orphan) return { ...made, status: 'orphaned', reasons: [r.orphan] };
  if (r.unchecked) return { ...made, status: 'unchecked', reasons: [r.unchecked] };
  const build = () => {
    const exported = target.exportProfile(r.render(), { models: r.config?.agents?.models, tiers: r.config?.agents?.tiers });
    const problems = checkProfile(exported, file, { plugin: false }).errors;
    if (problems.length) throw new Error(problems.join('; '));
    return prov.stamp(exported, { kind: record.kind, role, ref: record.ref, sources: prov.sourcesOf(record.kind, r.inputs) }, { canon: kind.canon, version: ctx.version });
  };
  const result = { ...made, build };
  if (entry.legacy) return { ...result, status: 'stale', stale: true, reasons: ['no provenance: generated by an older plugin, so edits cannot be told apart'] };
  const changed = prov.changedSources(record.sources, prov.sourcesOf(record.kind, r.inputs));
  const done = (stale, reasons, extra = {}) => ({ ...result, ...extra, stale, status: edited ? 'hand-edited' : stale ? 'stale' : 'up-to-date', reasons });
  if (!changed.length) return done(false, []);
  let wanted;
  try { wanted = build(); } catch (err) { return { ...made, status: 'unchecked', reasons: [`cannot render it again: ${err.message}`] }; }
  if (prov.contentHash(wanted, kind.canon) === record.content) return done(false, [], { restamp: true });
  return done(true, changed.map((n) => SOURCE_TEXT[n] ?? n));
}

/**
 * The generated profiles that exist in one CLI folder of the project but not in another (ADR-036: one project folder serves
 * Claude Code and opencode), for setup migration 001: `{ ...entry, build }` for each, rendered for the folder it is missing from.
 * A file already there is never replaced, unless `replace(file)` says it is a copy the opencode install wrote of this profile.
 */
function siblings(found, evaluated, ctx, { replace = () => false } = {}) {
  const targets = writeTargets(ctx.root, ctx.env);
  const seen = new Set();
  const out = [];
  found.forEach((f, i) => {
    if (f.legacy || !evaluated[i].build || seen.has(f.role)) return;
    seen.add(f.role);
    for (const target of targets) {
      const file = path.join(target.dir, `${f.role}.md`);
      if (fs.existsSync(file) && !replace(file)) continue;
      const e = evaluate({ ...f, file, target }, ctx);
      if (e.build) out.push({ ...e, file, runtime: target.id, reasons: [`not written for ${target.id} yet`] });
    }
  });
  return out;
}

/** For the setup migration (migrations/001): the generated profiles to write for the other CLI, `[{ file, role, runtime, replaces, build }]`. */
export function plannedSiblings(opts) {
  const ctx = opts.ctx ?? context(opts);
  const found = scan(ctx.root, ctx.env);
  const evaluated = found.map((e) => evaluate(e, ctx));
  return siblings(found, evaluated, ctx, { replace: opts.replace }).map((e) => ({ file: e.file, role: e.role, runtime: e.runtime, replaces: fs.existsSync(e.file), build: e.build }));
}

const installRuntimes = (env) => Object.keys(RUNTIMES).map((id) => RUNTIMES[id](env)).filter((rt) => typeof rt.syncInstall === 'function');

/** The org's profile extension folder when it is a local path; a remote one is not fetched here (`remote: true`). */
function extensionOf(ctx, given) {
  const ref = ctx.config?.extensions?.agentProfiles;
  if (given || !ref) return { dir: given, remote: false };
  const parsed = parseRef(ref, ctx.root);
  return parsed.kind === 'local' ? { dir: parsed.path, remote: false } : { dir: undefined, remote: true };
}

/** Install folders (opencode's agents, skills and commands) against a fresh plan: `[{ base, found, unchecked?, entries }]`. */
function syncInstalls(ctx, { mode, global, force, newFiles, prune, extensionDir }) {
  const ext = extensionOf(ctx, extensionDir);
  let catalog;
  const profiles = () => (catalog ??= discover({ projectRoot: ctx.root, extensionDir: ext.dir, includeUser: false, env: ctx.env }).profiles);
  return installRuntimes(ctx.env).flatMap((rt) => rt.installBases(ctx.root, { global }).map((base) => rt.syncInstall({
    base, pluginRoot: PLUGIN_ROOT, dataDir: rt.dataDir(), profiles, models: ctx.config?.agents?.models, tiers: ctx.config?.agents?.tiers,
    version: ctx.version, mode, force, newFiles, prune, catalogComplete: !ext.remote,
    skip: (key) => key.startsWith('agents/') && ctx.isRunning(path.basename(key, '.md')),
  })));
}

const publicEntry = ({ build: _b, own: _o, edited, restamp, ref: _r, ...e }) => ({ ...e, ...(edited ? { edited: true } : {}), ...(restamp ? { restamp: true } : {}) });

/** `{ plugin, entries, installs, counts, warnings }` of every generated agent, skill and command (read only). */
export function status(opts) {
  const ctx = opts.ctx ?? context(opts);
  const entries = scan(ctx.root, ctx.env).map((e) => evaluate(e, ctx));
  const installs = syncInstalls(ctx, { mode: 'status', global: !!opts.global, extensionDir: opts.extensionDir });
  const all = [...entries.map(publicEntry), ...installs.flatMap((i) => i.entries.map((e) => ({ ...e, runtime: 'install' })))];
  const counts = Object.fromEntries(STATUSES.map((s) => [s, all.filter((e) => e.status === s).length]));
  return { plugin: ctx.version, entries: all, installs: installs.map(({ entries: _e, result: _r, ...i }) => i), counts, warnings: warnings(all, installs) };
}

/** The warning lines of `status` for a caller that must not fail because of them (`watch-prs`, `pr-digest`): a failed check is one more line. */
export function warningLines(opts) {
  try {
    return status(opts).warnings;
  } catch (err) {
    return [`agents: could not check generated agents: ${err.message}`];
  }
}

/** One line per thing that needs attention, for the session start, `init-run`, `resume` and the PR digest. */
export function warnings(entries, installs = []) {
  const lines = [];
  const roles = (list) => [...new Set(list.map((e) => e.role ?? e.key))];
  const names = (list) => roles(list).slice(0, 6).join(', ');
  const count = (list) => roles(list).length; // one profile written for both CLIs counts once
  const stale = entries.filter((e) => e.status === 'stale');
  if (stale.length) lines.push(`agents: ${count(stale)} generated agent file${count(stale) === 1 ? ' is' : 's are'} stale after a plugin update (${names(stale)}): run "brief2app agents refresh"`);
  const edited = entries.filter((e) => e.status === 'hand-edited' && e.stale);
  if (edited.length) lines.push(`agents: ${count(edited)} hand-edited and stale (${names(edited)}): "agents refresh" writes a .new beside each; --force overwrites`);
  const orphans = entries.filter((e) => e.status === 'orphaned');
  if (orphans.length) lines.push(`agents: ${count(orphans)} orphaned (${names(orphans)}): its source is gone; "agents refresh --prune" removes the unedited ones`);
  for (const i of installs.filter((x) => x.unchecked)) lines.push(`agents: ${i.base}: ${i.unchecked}`);
  return lines;
}

/**
 * Regenerate what is stale. Returns `{ dryRun, plugin, refreshed, restamped, newFiles, deferred, handEdited, orphaned,
 * pruned, manual, unchecked, installs, errors }` (each a list of `{ file, role, reasons }`). `auto` (the session start)
 * only rewrites stale files that nobody edited, and leaves legacy files, orphans and global installs alone.
 * `force` overwrites hand-edited files (and, with `prune`, removes edited orphans); a running role is deferred.
 */
export function refresh(opts) {
  const { dryRun = false, force = false, prune = false, auto = false, global = false } = opts;
  const ctx = opts.ctx ?? context(opts);
  const res = { dryRun, plugin: ctx.version, refreshed: [], restamped: [], newFiles: [], deferred: [], handEdited: [], orphaned: [], pruned: [], manual: [], unchecked: [], installs: [], errors: [] };
  const item = (e, extra = {}) => ({ file: e.file, role: e.role, reasons: e.reasons, ...extra });
  const write = (e, dest = e.file) => {
    const text = e.build();
    if (fs.existsSync(dest) && fs.readFileSync(dest, 'utf8') === text) return false;
    if (!dryRun) atomicWrite(dest, text);
    return true;
  };
  for (const e of scan(ctx.root, ctx.env).map((x) => evaluate(x, ctx))) {
    try {
      if (e.status === 'unchecked') { (e.legacy ? res.manual : res.unchecked).push(item(e)); continue; }
      if (e.status === 'up-to-date' && !e.restamp) continue;
      if (e.status === 'orphaned') {
        if (prune && !auto && (!e.edited || force)) { res.pruned.push(item(e)); if (!dryRun) fs.rmSync(e.file); } else res.orphaned.push(item(e));
        continue;
      }
      if (ctx.isRunning(e.role, e.own)) { res.deferred.push(item(e, { reason: 'the agent is running' })); continue; }
      const guarded = e.edited || e.legacy;
      if (e.stale && guarded && !force) {
        if (auto) (e.legacy ? res.manual : res.handEdited).push(item(e));
        else { write(e, `${e.file}.new`); res.newFiles.push(item(e, { new: `${e.file}.new` })); }
        continue;
      }
      if (e.edited && !e.stale && !force) { res.handEdited.push(item(e)); continue; }
      if (write(e)) (e.restamp ? res.restamped : res.refreshed).push(item(e));
    } catch (err) {
      res.errors.push(`${e.file}: ${err.message}`);
    }
  }
  res.installs = syncInstalls(ctx, { mode: dryRun ? 'status' : 'refresh', global: global && !auto, force, newFiles: !auto, prune: prune && !auto, extensionDir: opts.extensionDir })
    .map(({ result, entries, ...i }) => ({ ...i, changed: entries.filter((x) => x.status === 'stale' && !x.deferred).map((x) => x.key), deferred: entries.filter((x) => x.deferred).map((x) => x.key),
      handEdited: entries.filter((x) => x.status === 'hand-edited').map((x) => x.key), orphaned: entries.filter((x) => x.status === 'orphaned').map((x) => x.key), newFiles: result?.newFiles ?? [] }));
  return res;
}

/** The lines `init-run`, `resume` and the session start print after a refresh: what changed and what needs a person. */
export function summary(r) {
  const lines = [];
  const files = (list) => list.map((x) => path.basename(x.file ?? x)).join(', ');
  if (r.refreshed.length) lines.push(`agents: refreshed ${r.refreshed.length} generated agent file${r.refreshed.length === 1 ? '' : 's'} after a plugin update (${files(r.refreshed)}); a running session may need "/agents" to reload`);
  const install = r.installs.flatMap((i) => i.changed ?? []);
  if (install.length) lines.push(`agents: refreshed ${install.length} installed skill, command or agent file${install.length === 1 ? '' : 's'}`);
  if (r.deferred.length) lines.push(`agents: ${r.deferred.length} not refreshed because the agent is running (${files(r.deferred)}); run "brief2app agents refresh" when it returns`);
  if (r.handEdited.length) lines.push(`agents: ${r.handEdited.length} hand-edited and stale (${files(r.handEdited)}): "brief2app agents refresh" writes a .new beside each`);
  if (r.newFiles.length) lines.push(`agents: ${r.dryRun ? 'would write' : 'wrote'} the current version beside ${r.newFiles.length} hand-edited or older file${r.newFiles.length === 1 ? '' : 's'} as <file>.new (${files(r.newFiles)}): merge it by hand, or run "brief2app agents refresh --force" to overwrite`);
  if (r.orphaned.length) lines.push(`agents: ${r.orphaned.length} orphaned, its source is gone (${files(r.orphaned)}): "brief2app agents refresh --prune" removes the unedited ones`);
  if (r.manual.length) lines.push(`agents: ${r.manual.length} generated by an older plugin (${files(r.manual)}): see "brief2app agents status"`);
  for (const i of r.installs.filter((x) => x.unchecked)) lines.push(`agents: ${i.base}: ${i.unchecked}`);
  for (const e of r.errors) lines.push(`agents: ${e}`);
  return lines;
}

/**
 * The session start (dependency hook, opencode plugin setup, `init-run`, `resume`): refresh what is stale and not edited
 * when `agents.autoRefresh` is on (default), else only report. Never throws; returns `{ refresh?, warnings }`.
 */
export function sessionStart(opts) {
  try {
    const ctx = opts.ctx ?? context(opts);
    if (ctx.config?.agents?.autoRefresh === false) return { refresh: false, warnings: status({ ...opts, ctx }).warnings };
    const r = refresh({ ...opts, ctx, auto: true });
    return { refresh: true, result: r, warnings: summary(r) };
  } catch (err) {
    return { refresh: false, warnings: [`agents: could not check generated agents: ${err.message}`] };
  }
}

/**
 * Write a lane developer (`<repo>-developer`, continuous flow) to every CLI folder of the project (ADR-036) from the repo
 * section the orchestrator wrote, with its provenance. A file that is not ours (no provenance) is kept unless `force`.
 * `file` is the running runtime's copy; `written` and `files` say what was written, `kept` that a hand-written file stayed.
 * `repo` is recorded in the provenance: a profile of the same name generated for another repo (api-migration and api both map to
 * api-migration-developer) is refused in either creation order, whatever `force` says, and the same repo regenerates its own.
 */
export function writeLaneDeveloper({ root, run, role, description, preamble, config, rt, force = false, env = process.env, laneId = 'developer', repo = null }) {
  const file = path.join(rt.agentProfilesDir(root), `${role}.md`);
  const kind = lane.LANES[laneId].kind;
  const clash = repo === null ? null : profileTargets(root, env).map((t) => path.join(t.dir, `${role}.md`)).map((f) => ({ f, other: fs.existsSync(f) ? prov.read(fs.readFileSync(f, 'utf8'))?.ref?.repo : null })).find((x) => x.other && x.other !== repo);
  if (clash) return { file, errors: [`${clash.f} was generated for repo ${clash.other}, and repo ${repo} maps to the same agent name ${role}: rename one repo folder (agent names are kebab-case)`] };
  const r = writeProfile({
    root, env, active: rt.id, role, text: lane.render({ role, description, preamble, lane: laneId }), models: config?.agents?.models, tiers: config?.agents?.tiers,
    record: { kind, role, ref: { run, ...(repo === null ? {} : { repo }) }, sources: prov.sourcesOf(kind, lane.inputs({ run, role, config })) },
    canon: lane.canon, keep: (existing) => !prov.read(existing) && !force,
  });
  if (r.errors.length) return { file, errors: r.errors };
  return { file, files: r.written, ...(r.written.length ? { written: true } : {}), ...(r.kept.length ? { kept: true } : {}) };
}
