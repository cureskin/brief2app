// A workspace is a folder with the repos of one or more projects side by side. This file finds the git repos there
// (`onboard init --all`), says which are not onboarded yet (`onboard status`, `--add-new`) and warns once, per place,
// when an `--all` project has new repos. Scripts only, nothing is cloned or changed in a repo.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PLUGIN_ROOT } from '../setup/deps.mjs';
import { parseRepo, resolveTarget, readManifest } from '../improve/improve-target.mjs';
import { readJsonIfExists } from '../../util/fsutil.mjs';
import * as pp from './project-profile.mjs';

const REPO_RE = /^[A-Za-z0-9_.-]+$/;
/** The places that warn, each once per set of new repos (the marker is kept per place in the onboarding state). */
export const SURFACES = ['session-start', 'init-run', 'pr-digest'];

const gitOut = (dir, args) => {
  try { return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
};

/** GitHub `owner/name` of every remote of a checkout (a fork has its upstream beside origin). */
export function remotesOf(dir) {
  return gitOut(dir, ['config', '--get-regexp', '^remote\\..*\\.url$']).split('\n').map((l) => parseRepo(l.split(/\s+/)[1])).filter(Boolean);
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/**
 * Why a folder is the plugin's own checkout, or null. The plugin improves itself through its fork, so it is never part
 * of a project: the folder is this plugin, or a checkout of the plugin's repo (its manifest names brief2app), or a remote
 * of it is the self-improvement target (`selfImprove.target`, else the plugin manifest's repository) or a fork of it (same
 * repository name under another owner).
 */
export function selfReason(dir, { target, pluginRoot = PLUGIN_ROOT, pluginName } = {}) {
  if (real(dir) === real(pluginRoot)) return 'the plugin itself (the running brief2app checkout)';
  const manifest = readJsonIfExists(path.join(dir, '.claude-plugin', 'plugin.json'));
  if (manifest?.name && manifest.name === pluginName) return `a checkout of the plugin repo (.claude-plugin/plugin.json names ${pluginName})`;
  if (target) {
    const [, name] = target.split('/');
    for (const remote of remotesOf(dir)) {
      if (remote.toLowerCase() === target.toLowerCase()) return `its remote ${remote} is the self-improvement target`;
      if (remote.split('/')[1]?.toLowerCase() === name.toLowerCase()) return `its remote ${remote} is a fork of the self-improvement target ${target}`;
    }
  }
  return null;
}

/** The self-improvement target `owner/name` (org selfImprove.target, else the plugin manifest), or null. */
function selfTarget(config) {
  try { return resolveTarget({ orgTarget: config?.selfImprove?.target }).repo; } catch { return parseRepo(readManifest().repository); }
}

/**
 * The git repos side by side in `root`: `{ repos, excluded, skipped }`. Folders are listed in name order; hidden folders
 * and node_modules are not folders of the workspace. `skipped`: `{ name, reason }` for a folder that is not a git repo
 * or is the plugin's own checkout; `excluded`: the git repos left out with `exclude`. The org knowledge repo is a repo
 * like any other: it is included unless excluded.
 */
export function discoverRepos(root, { exclude = [], config = null, pluginRoot = PLUGIN_ROOT } = {}) {
  const target = selfTarget(config);
  const pluginName = readManifest(pluginRoot).name;
  const repos = [];
  const excluded = [];
  const skipped = [];
  const folders = fs.readdirSync(root, { withFileTypes: true }).filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.') && e.name !== 'node_modules')
    .filter((e) => fs.statSync(path.join(root, e.name), { throwIfNoEntry: false })?.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const { name } of folders) {
    const dir = path.join(root, name);
    if (!fs.existsSync(path.join(dir, '.git'))) { skipped.push({ name, reason: 'not a git repo' }); continue; }
    if (!REPO_RE.test(name)) { skipped.push({ name, reason: 'the folder name is not a valid repo name (letters, digits, . _ -)' }); continue; }
    const self = selfReason(dir, { target, pluginRoot, pluginName });
    if (self) { skipped.push({ name, reason: `the plugin's own checkout: ${self}` }); continue; }
    if (exclude.includes(name)) { excluded.push({ name, reason: 'excluded with --exclude' }); continue; }
    repos.push(name);
  }
  for (const x of exclude) if (!folders.some((f) => f.name === x)) skipped.push({ name: x, reason: '--exclude names a folder that is not in the workspace' });
  return { repos, excluded, skipped };
}

/**
 * Where an `--all` project stands against the workspace: the git repos not in the project and not excluded (`newRepos`),
 * and the excluded ones that exist (`excluded`, listed apart so they are never mistaken for new).
 */
export function workspaceDrift(root, state, config = null) {
  const found = discoverRepos(root, { exclude: [], config });
  const left = new Set(state.exclude ?? []);
  return {
    newRepos: found.repos.filter((r) => !state.repos.includes(r) && !left.has(r)),
    excluded: found.repos.filter((r) => left.has(r) && !state.repos.includes(r)).map((name) => ({ name, reason: 'excluded with --exclude' })),
  };
}

/**
 * One warning line per `--all` project with new repos, once per place and set of repos: a place (`surface`) that already
 * warned about this very set stays quiet, one that sees a different set warns again. `project` limits it to one
 * project. Never throws: a state it cannot read gives no line.
 */
export function newRepoWarnings(root, { surface, project } = {}) {
  const dir = path.join(root, '.brief2app', 'onboarding');
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const lines = [];
  for (const name of names.filter((n) => !project || n === project).sort()) {
    try {
      const state = pp.loadOnboarding(root, name);
      if (!state.all) continue;
      const { newRepos } = workspaceDrift(root, state, readJsonIfExists(path.join(dir, name, 'effective-config.json'))?.config ?? null);
      if (!newRepos.length || JSON.stringify(state.notified?.[surface]) === JSON.stringify(newRepos)) continue;
      state.notified = { ...(state.notified ?? {}), [surface]: newRepos };
      pp.saveOnboarding(root, state);
      lines.push(`WARN onboarding: project ${name} has ${newRepos.length} new repo${newRepos.length > 1 ? 's' : ''} in the workspace, not onboarded yet: ${newRepos.join(', ')}. Onboard them with /brief2app:onboard ${name} --add-new, or one at a time with --add <repo>.`);
    } catch { /* a state that cannot be read is reported by onboard status */ }
  }
  return lines;
}
