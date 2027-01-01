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
import { PLUGIN_ROOT, packageInfo, pluginVersion } from '../setup/deps.mjs';
import * as prov from './agent-provenance.mjs';
import * as lane from './agent-lane.mjs';
import * as compliance from '../compliance/compliance.mjs';
import * as pp from '../project/project-profile.mjs';
import * as st from '../run/state.mjs';
import { readRegistry, registryFile } from '../delivery/agents-registry.mjs';
import { atomicWrite, readJsonIfExists } from '../../util/fsutil.mjs';
import { parseFrontmatter } from '../../util/frontmatter.mjs';
import { checkProfile, discover } from './catalog.mjs';
import { writeProfile } from './profile-write.mjs';
import { findOrgSource, parseRef, resolveConfig } from '../config/resolve.mjs';
import { RUNTIMES, hosts, profileTargets, writeTargets } from '../../runtime/index.mjs';
import { saveAdoptBackup } from '../setup/setup-migrate.mjs';

export const STATUSES = Object.freeze(['up-to-date', 'stale', 'update-required', 'hand-edited', 'orphaned', 'unchecked']);

const NO_VERSION = 'no plugin version recorded (written by an older plugin): update required';

const SOURCE_TEXT = Object.freeze({ base: 'the base profile changed', generator: 'the generator changed', inputs: 'its inputs changed' });
const RUN_IN_TEXT = /\.brief2app\/runs\/(\d{8}-\d{6}-[a-f0-9]{6})/;
const LEGACY_MARKERS = Object.freeze([
  [pp.DEV_MARKER, 'onboard agents <project>', null],
  [compliance.GENERATED_MARKER, 'compliance agents <run>', 'compliance-agent'],
]);

const effectiveOf = (root, run) => readJsonIfExists(path.join(st.runDir(root, run), 'effective-config.json'))?.config ?? null;

/** A lane developer kind (`<repo>-developer` or `<repo>-migration-developer`): rendered again from its "Your repo" section and the lane's base profile. */
function laneKind(laneId) {
  return {
    canon: lane.canon,
    resolve({ record, ctx, text, legacy }) {
      const run = record.ref?.run ?? null;
      if (run && !fs.existsSync(st.runDir(ctx.root, run))) return { orphan: `run ${run} is gone` };
      const preamble = lane.preambleOf(text) ?? (legacy ? lane.bodyOf(text) : null);
      if (preamble === null) return { unchecked: `the "${lane.LANE_HEADING}" heading is gone: the file cannot be split into its repo section and the plugin's developer profile` };
      const config = run ? effectiveOf(ctx.root, run) : null;
      const { description } = parseFrontmatter(text).frontmatter;
      const goals = lane.repoGoalsOf(text, preamble);
      const note = legacy && goals.unsure.length ? `the goal ${goals.unsure.map((g) => JSON.stringify(g)).join(', ')} names a repo that the "Your repo" section does not mention: kept as it was, check that it belongs to this lane` : undefined;
      return { config, note, inputs: lane.inputs({ run, role: record.role, config }), render: () => lane.render({ role: record.role, description, preamble, goals: goals.kept, lane: laneId }) };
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

/**
 * The org config for a session without a run to read it from: the active run's copy, else resolved from caches and files only
 * (never the network). `userConfigPath` and `userSelfImprove` are the plugin's own options (Claude Code's userConfig, opencode's
 * plugin options). `{ config, orgUnavailable }`: `orgUnavailable` is true when an org config is configured but was not loaded
 * (not cached and the offline fetch failed, or it is invalid), so `config` is the built-in defaults or null.
 */
export async function loadConfigDetailed({ root, run = null, env = process.env, userConfigPath, userSelfImprove }) {
  const id = run ?? st.getActiveRun(root);
  const own = id ? readJsonIfExists(path.join(st.runDir(root, id), 'effective-config.json')) : null;
  if (own?.config) return { config: own.config, orgUnavailable: false };
  const source = findOrgSource({ env, userConfigPath, projectRoot: root });
  try {
    const r = await resolveConfig({ projectRoot: root, userConfigPath, userSelfImprove, env: { ...env, B2A_CACHE_TTL_MINUTES: '525600' }, fetchImpl: () => Promise.reject(new Error('offline')) });
    return { config: r.config, orgUnavailable: !!source && !r.sources.some((x) => x.layer === source.layer && x.sha256) };
  } catch {
    return { config: null, orgUnavailable: !!source };
  }
}

/** The org config alone (see `loadConfigDetailed`), or null. */
export async function loadConfig(opts) {
  return (await loadConfigDetailed(opts)).config;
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

/**
 * A profile with no provenance that an older plugin generated: its marker comment, or the lane developer's shape
 * (`x-brief2app` role and tier, and the plugin's developer profile). `problem` says why its plugin part cannot be located.
 */
function legacyOf(text, role) {
  const marker = LEGACY_MARKERS.find(([m]) => text.includes(m));
  if (marker) return { kind: marker[2], next: marker[1] };
  if (!/-developer$/.test(role) || /-migration-developer$/.test(role)) return null; // the migration developer is newer than provenance: never an older plugin's file
  let fm;
  try { fm = parseFrontmatter(text).frontmatter; } catch { return null; }
  if (fm['x-brief2app']?.role !== role || fm.name !== role || !fm['x-brief2app'].tier || !text.includes('Developer profile (brief2app)')) return null;
  const problem = lane.problemOf(text);
  return { kind: 'lane-developer', ...(problem ? { problem } : {}) };
}

function evaluate(entry, ctx) {
  const { file, text, target, role, legacy } = entry;
  const base = { file, role, runtime: target.id, plugin: entry.record?.plugin ?? null };
  const runInText = text.match(RUN_IN_TEXT)?.[1];
  const live = (r) => (r && fs.existsSync(st.runDir(ctx.root, r)) ? r : null); // a lane developer's run must still exist to be read
  const legacyRun = legacy?.kind === 'lane-developer' ? live(runInText) ?? live(ctx.runs[0]) : runInText ?? ctx.runs[0] ?? null;
  const record = entry.record ?? { kind: legacy.kind, role, ref: { run: legacyRun } };
  const kind = KINDS[record.kind];
  const required = (why) => ({ ...base, kind: record.kind ?? 'unknown', status: 'update-required', stale: true, legacy: true, reasons: [NO_VERSION, ...(legacy.next ? [`${why}: regenerate with "brief2app ${legacy.next}"`] : [why])] });
  if (!kind) {
    if (legacy) return required('it cannot be regenerated from the file');
    return { ...base, kind: record.kind ?? 'unknown', status: 'unchecked', reasons: [`unknown kind "${record.kind}": written by a newer plugin`] };
  }
  const edited = !legacy && prov.contentHash(text, kind.canon) !== record.content;
  const made = { ...base, kind: record.kind, ref: record.ref, edited, legacy: !!legacy, own: record.ref?.run };
  let r;
  try { r = kind.resolve({ record, ctx, text, legacy }); } catch (err) { return legacy ? required(err.message) : { ...made, status: 'unchecked', reasons: [err.message] }; }
  if (r.orphan) return legacy ? required(r.orphan) : { ...made, status: 'orphaned', reasons: [r.orphan] };
  if (r.unchecked) return legacy ? required(r.unchecked) : { ...made, status: 'unchecked', reasons: [r.unchecked] };
  const build = () => {
    const exported = target.exportProfile(r.render(), { models: r.config?.agents?.models, tiers: r.config?.agents?.tiers });
    const problems = checkProfile(exported, file, { plugin: false }).errors;
    if (problems.length) throw new Error(problems.join('; '));
    return prov.stamp(exported, { kind: record.kind, role, ref: record.ref, sources: prov.sourcesOf(record.kind, r.inputs) }, { canon: kind.canon, version: ctx.version });
  };
  const result = { ...made, build };
  if (legacy) return { ...result, ...(r.note ? { note: r.note } : {}), status: 'update-required', stale: true, ...(legacy.problem ? { ambiguous: legacy.problem } : {}), reasons: [NO_VERSION, ...(legacy.problem ? [`its plugin part cannot be told from the rest (${legacy.problem}): the current version is written beside it as .new`] : [])] };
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
function siblings(found, evaluated, ctx, { replace = () => false, include = (f, e) => !f.legacy && e.build } = {}) {
  const targets = writeTargets(ctx.root, ctx.env);
  const seen = new Set();
  const out = [];
  found.forEach((f, i) => {
    if (!include(f, evaluated[i]) || seen.has(f.role)) return;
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

/**
 * For the setup migration (migrations/002) and `agents refresh`: the profiles with no plugin version (`update-required`) that
 * can be regenerated. `{ adopt: [{ role, file, runtime, replaces?, text }], flagged: [{ role, file, reason, text }], manual: [{ role, file, reasons }] }`:
 * `adopt` are rewritten in place (a missing copy for the other CLI is added, `replaces` marks the opencode install's copy
 * it takes over), `flagged` have a plugin part that cannot be located, so only a `.new` is written, and `manual` cannot be
 * regenerated from the file at all.
 */
export function plannedAdoptions(opts) {
  const ctx = opts.ctx ?? context(opts);
  const found = scan(ctx.root, ctx.env);
  const evaluated = found.map((e) => evaluate(e, ctx));
  const out = { adopt: [], flagged: [], manual: [] };
  found.forEach((f, i) => {
    const e = evaluated[i];
    if (!f.legacy) return;
    if (!e.build) out.manual.push({ role: f.role, file: f.file, reasons: e.reasons });
    else if (e.ambiguous) out.flagged.push({ role: f.role, file: f.file, runtime: e.runtime, reason: e.ambiguous, text: e.build() });
    else if (!ctx.isRunning(f.role, e.own)) out.adopt.push({ role: f.role, file: f.file, runtime: e.runtime, old: f.text, text: e.build(), ...(e.note ? { note: e.note } : {}) });
  });
  const clean = (f, e) => f.legacy && e.build && !e.ambiguous;
  for (const e of siblings(found, evaluated, ctx, { replace: opts.replace, include: clean })) out.adopt.push({ role: e.role, file: e.file, runtime: e.runtime, replaces: fs.existsSync(e.file), text: e.build() });
  return out;
}

/** Runtimes with a file-copy install to keep current; not while the package plugin runs (it replaces the copies, ADR-037: refreshing would write back what the setup migration removed). */
const installRuntimes = (env) => Object.keys(RUNTIMES).map((id) => RUNTIMES[id](env)).filter((rt) => typeof rt.syncInstall === 'function' && !rt.packageActive?.());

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

const publicEntry = ({ build: _b, own: _o, edited, restamp, ref: _r, legacy: _l, ...e }) => ({ ...e, ...(edited ? { edited: true } : {}), ...(restamp ? { restamp: true } : {}) });

/**
 * `{ plugin, package, entries, installs, counts, warnings }` of every generated agent, skill and command (read only). `plugin` is
 * the plugin version; `package` is the package this code runs from (`{ name, version, root, active }`, `active`: it runs as
 * opencode's package plugin, ADR-037), which is what `opencode plugin list` shows.
 */
export function status(opts) {
  const ctx = opts.ctx ?? context(opts);
  const entries = scan(ctx.root, ctx.env).map((e) => evaluate(e, ctx));
  const installs = syncInstalls(ctx, { mode: 'status', global: !!opts.global, extensionDir: opts.extensionDir });
  const all = [...entries.map(publicEntry), ...installs.flatMap((i) => i.entries.map((e) => ({ ...e, runtime: 'install' })))];
  const counts = Object.fromEntries(STATUSES.map((s) => [s, all.filter((e) => e.status === s).length]));
  return { plugin: ctx.version, package: { ...packageInfo(), active: hosts(ctx.env).some((h) => h.packageActive()) }, entries: all, installs: installs.map(({ entries: _e, result: _r, ...i }) => i), counts, warnings: warnings(all, installs) };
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
  const required = entries.filter((e) => e.status === 'update-required');
  if (required.length) lines.push(`agents: ${count(required)} generated agent file${count(required) === 1 ? ' has' : 's have'} no plugin version, so an update is required (${names(required)}): run "brief2app agents refresh"`);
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
 * only rewrites stale files that nobody edited, and leaves orphans and global installs alone. A profile with no plugin version
 * (`update-required`) is regenerated from the current plugin and stamped, after its original is saved under
 * `.brief2app/backups/adopt-<ts>` (`adopted`, `backup`); one whose plugin part cannot be located gets a `.new` beside it, and
 * `adopt: false` (a rollback paused it) leaves it in `manual`.
 * `force` overwrites hand-edited files (and, with `prune`, removes edited orphans); a running role is deferred.
 */
export function refresh(opts) {
  const { dryRun = false, force = false, prune = false, auto = false, global = false, adopt = true } = opts;
  const ctx = opts.ctx ?? context(opts);
  const res = { dryRun, plugin: ctx.version, adopted: [], refreshed: [], restamped: [], newFiles: [], deferred: [], handEdited: [], orphaned: [], pruned: [], manual: [], unchecked: [], installs: [], errors: [] };
  const item = (e, extra = {}) => ({ file: e.file, role: e.role, reasons: e.reasons, ...extra });
  const write = (e, dest = e.file) => {
    const text = e.build();
    if (fs.existsSync(dest) && fs.readFileSync(dest, 'utf8') === text) return false;
    if (!dryRun) atomicWrite(dest, text);
    return true;
  };
  const adoptable = [];
  const found = scan(ctx.root, ctx.env);
  const evaluated = found.map((x) => evaluate(x, ctx));
  for (const e of evaluated) {
    try {
      if (e.status === 'update-required') {
        if (!e.build) res.manual.push(item(e));
        else if (ctx.isRunning(e.role, e.own)) res.deferred.push(item(e, { reason: 'the agent is running' }));
        else if (e.ambiguous) { write(e, `${e.file}.new`); res.newFiles.push(item(e, { new: `${e.file}.new` })); }
        else if (!adopt) res.manual.push(item(e));
        else adoptable.push(e);
        continue;
      }
      if (e.status === 'unchecked') { res.unchecked.push(item(e)); continue; }
      if (e.status === 'up-to-date' && !e.restamp) continue;
      if (e.status === 'orphaned') {
        if (prune && !auto && (!e.edited || force)) { res.pruned.push(item(e)); if (!dryRun) fs.rmSync(e.file); } else res.orphaned.push(item(e));
        continue;
      }
      if (ctx.isRunning(e.role, e.own)) { res.deferred.push(item(e, { reason: 'the agent is running' })); continue; }
      if (e.stale && e.edited && !force) {
        if (auto) res.handEdited.push(item(e));
        else { write(e, `${e.file}.new`); res.newFiles.push(item(e, { new: `${e.file}.new` })); }
        continue;
      }
      if (e.edited && !e.stale && !force) { res.handEdited.push(item(e)); continue; }
      if (write(e)) (e.restamp ? res.restamped : res.refreshed).push(item(e));
    } catch (err) {
      res.errors.push(`${e.file}: ${err.message}`);
    }
  }
  if (adoptable.length) {
    const roles = new Set(adoptable.map((e) => e.role));
    const apply = () => {
      for (const e of adoptable) {
        try { write(e); res.adopted.push(item(e, e.note ? { note: e.note } : {})); } catch (err) { res.errors.push(`${e.file}: ${err.message}`); }
      }
      for (const e of siblings(found, evaluated, ctx, { include: (f, x) => f.legacy && x.build && !x.ambiguous && roles.has(f.role) })) {
        try { write(e); res.adopted.push(item(e)); } catch (err) { res.errors.push(`${e.file}: ${err.message}`); }
      }
    };
    if (dryRun) apply();
    else res.backup = saveAdoptBackup(ctx.root, adoptable.map((e) => e.file), { plugin: ctx.version, apply });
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
  const adopted = new Set((r.adopted ?? []).map((x) => x.role));
  if (adopted.size) lines.push(`agents: ${r.dryRun ? 'would adopt' : 'adopted'} ${adopted.size} legacy profile${adopted.size === 1 ? '' : 's'} (plugin v${r.plugin}): they recorded no plugin version, so they ${r.dryRun ? 'would be' : 'were'} regenerated and stamped (${[...adopted].join(', ')})${r.backup ? `; the originals are in .brief2app/backups/${r.backup}` : ''}`);
  for (const a of r.adopted ?? []) if (a.note) lines.push(`agents: ${path.basename(a.file)}: ${a.note}`);
  if (r.refreshed.length) lines.push(`agents: refreshed ${r.refreshed.length} generated agent file${r.refreshed.length === 1 ? '' : 's'} after a plugin update (${files(r.refreshed)}); a running session may need "/agents" to reload`);
  const install = r.installs.flatMap((i) => i.changed ?? []);
  if (install.length) lines.push(`agents: refreshed ${install.length} installed skill, command or agent file${install.length === 1 ? '' : 's'}`);
  if (r.deferred.length) lines.push(`agents: ${r.deferred.length} not refreshed because the agent is running (${files(r.deferred)}); run "brief2app agents refresh" when it returns`);
  if (r.handEdited.length) lines.push(`agents: ${r.handEdited.length} hand-edited and stale (${files(r.handEdited)}): "brief2app agents refresh" writes a .new beside each`);
  if (r.newFiles.length) lines.push(`agents: ${r.dryRun ? 'would write' : 'wrote'} the current version beside ${r.newFiles.length} hand-edited or older file${r.newFiles.length === 1 ? '' : 's'} as <file>.new (${files(r.newFiles)}): merge it by hand, or run "brief2app agents refresh --force" to overwrite`);
  if (r.orphaned.length) lines.push(`agents: ${r.orphaned.length} orphaned, its source is gone (${files(r.orphaned)}): "brief2app agents refresh --prune" removes the unedited ones`);
  if (r.manual.length) lines.push(`agents: ${r.manual.length} with no plugin version need an update (${files(r.manual)}): run "brief2app agents refresh", see "brief2app agents status"`);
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
