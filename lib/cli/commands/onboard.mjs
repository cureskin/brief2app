import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { PLUGIN_ROOT } from '../../core/setup/deps.mjs';
import { assertValid } from '../../util/validate.mjs';
import { resolveConfig } from '../../core/config/resolve.mjs';
import * as ap from '../../core/run/approvals.mjs';
import { readJson, readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import { companionStatus, requiredCompanionsProblem } from '../../core/setup/companions.mjs';
import * as pp from '../../core/project/project-profile.mjs';
import * as impact from '../../core/impact/impact.mjs';
import { repoFacts } from '../../core/project/repo-facts.mjs';
import { buildSystemIndex } from '../../core/project/system-index.mjs';
import * as workspaceLib from '../../core/project/workspace.mjs';
import * as repoLinksLib from '../../core/project/repo-links.mjs';
import * as orgProposal from '../../core/improve/org-proposal.mjs';
import * as engines from '../../infra/engines/index.mjs';
import * as engineInstall from '../../infra/engines/install.mjs';
import { runtime, sharedDataDir } from '../../hosts/index.mjs';
import { UsageError } from '../shared/errors.mjs';
import { assertRequiredCompanions, onboardEffective, rememberOrgFlag } from '../shared/org-config.mjs';
import { enginePlan, ensureEnginesFor, stopOnEngineFailure, writeEngineReport } from '../shared/engines.mjs';
import { fetchRepos } from '../shared/run-context.mjs';
import { out, projectRoot } from '../shared/io.mjs';

/** The preflight note for companions that are missing or could not be detected (never reported as installed). */
function companionNote({ missing, unknown }) {
  const parts = [];
  if (missing.length) parts.push('ask the human to install the missing companion plugins (or continue without them); after installing, start a new session and run the same onboard command: it resumes');
  if (unknown.length) parts.push(`could not tell whether ${unknown.join(' and ')} ${unknown.length > 1 ? 'are' : 'is'} installed: tell the human it is unknown, never say it is installed`);
  return parts.length ? parts.join('. ') : 'nothing to install first';
}

/** Facts of one repo (onboard facts), next to the onboarding state: regenerable, so not part of the profile. */
const factsFile = (root, project, repo) => path.join(pp.onboardingDir(root, project), 'facts', `${repo}.json`);

/** Fetch one repo's origin (best effort) before a snapshot, so the default branch is the remote one. */
function fetchDefault(repoDir, name) {
  try {
    execFileSync('git', ['-C', repoDir, 'fetch', '--quiet', 'origin'], { stdio: ['ignore', 'ignore', 'pipe'] });
    return [];
  } catch (err) {
    return [`fetch ${name}: ${String(err.stderr || err.message).trim().split('\n')[0]}`];
  }
}

/** Errors that keep G0 from being presented or approved. */
function onboardGateErrors(state, config) {
  const errs = [];
  if (state.missing.length) errs.push(`missing repos: ${state.missing.join(', ')} (clone them side by side in the workspace, then "onboard init --project ${state.project} --recheck")`);
  for (const s of pp.ONBOARD_STEPS.slice(0, -1)) if (!['done', 'skipped'].includes(state.steps[s]?.status)) errs.push(`step ${s} is ${state.steps[s]?.status ?? 'pending'}`);
  errs.push(...pp.checkProfileFiles(state.profileDir, { repos: state.repos, config }));
  // The smoke task is attempted per repo even when it fails (a failure does not block G0); it is never skipped.
  if (state.steps.smoke?.status === 'skipped') errs.push(`step smoke was skipped: attempt the smoke task per repo and record each result ("onboard smoke ${state.project} <repo> --status passed|failed")`);
  if (['done', 'skipped'].includes(state.steps.smoke?.status)) {
    for (const r of state.refresh?.length ? state.refresh : state.repos) if (!state.smoke?.[r]) errs.push(`no smoke result for ${r} ("onboard smoke ${state.project} ${r} --status passed|failed")`);
  }
  return errs;
}

/**
 * The checked repo links of a profile: what the scripts found in the system map and index, corrected by the system
 * mapper's link-corrections.json (never added to by an agent). { links, derived, applied, errors }.
 */
function profileLinks(dir, repos) {
  const systemMap = readJsonIfExists(path.join(dir, 'system-map.json'));
  if (!systemMap) return { links: [], derived: 0, applied: [], errors: ['system-map.json is missing: run the system-map step'] };
  return repoLinksLib.repoLinks({ systemMap, index: readJsonIfExists(path.join(dir, 'system-index.json')), corrections: readJsonIfExists(path.join(dir, repoLinksLib.CORRECTIONS_FILE)), repos });
}

/** Which convention applies to a file of a repo: folder, then repo, then org (org always for policy). */
function conventionOut(dir, [, repo, file], values) {
  if (!repo || !file) throw new UsageError('onboard convention <project> <repo> <file> [--new]');
  out({ repo, file, ...pp.conventionFor(readJsonIfExists(pp.repoMapFile(dir, repo)), file, { newFile: values.new }), policy: 'org config, always' });
}

export const meta = {
  name: 'onboard',
  usage: [
    'onboard preflight [--project <name>]   (before onboarding: engines and companion plugins to install first)',
    'onboard init --project <name> --repos a,b [--profile-dir <dir>] [--restart|--refresh [--fetch]|--recheck]   (onboard an existing project; the same command resumes)',
    'onboard init --project <name> --all [--exclude a,b]   (every git repo side by side in the workspace)',
    'onboard init --project <name> --add a,b | --add-new [--exclude a,b]',
    'onboard add <project> <repo>...   (add repos later)',
    'onboard links|org-config <project>   (the repo links, and the proposal for the org config\'s projects.<name>.repos and links)',
    'onboard status|next|compliance|agents|gate|stale <project>',
    'onboard check <project> [--step <step>]',
    'onboard step <project> <step> <status>',
    'onboard record-repo|smoke <project> <repo>',
    'onboard snapshot <project> [<repo>...] [--fetch|--remove]',
    'onboard facts <project> [<repo>...] | --dir <repo folder>',
    'onboard system-index <project>   (script-first onboarding: pinned snapshots, repo facts, dependency index)',
    'onboard approve <project> [--decision approve|approve_with_changes|reject] [--steps read-repos,system-map] [--comment ...]',
    'onboard convention <project> <repo> <file> [--new]',
  ],
};

export const run = async ([actionArg, ...rest]) => {
  let action = actionArg;
  const usage = 'onboard preflight [--project <name>] [--org-config <ref>] | onboard init --project <name> (--repos a,b | --all [--exclude a,b]) [--profile-dir <dir>] [--org-config <ref>] [--restart|--refresh|--recheck] | '
    + 'onboard init --project <name> (--add a,b | --add-new [--exclude a,b]) | onboard add <project> <repo>... | onboard status|next|compliance|agents|gate|stale|links|org-config <project> | onboard check <project> [--step <step>] | '
    + 'onboard snapshot <project> [<repo>...] [--fetch|--remove] | onboard facts <project> [<repo>...] | onboard facts --dir <repo folder> | onboard system-index <project> | '
    + 'onboard step <project> <step> <status> | onboard record-repo <project> <repo> | onboard smoke <project> <repo> --status passed|failed | onboard approve <project> [--decision ...] [--steps a,b] | onboard convention <project> <repo> <file> [--new]';
  const root = projectRoot();
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    project: { type: 'string' }, repos: { type: 'string' }, all: { type: 'boolean', default: false }, exclude: { type: 'string' }, add: { type: 'string' }, 'add-new': { type: 'boolean', default: false },
    'profile-dir': { type: 'string' }, 'org-config': { type: 'string' }, 'user-org-config': { type: 'string' },
    restart: { type: 'boolean', default: false }, refresh: { type: 'boolean', default: false }, recheck: { type: 'boolean', default: false }, fetch: { type: 'boolean', default: false },
    error: { type: 'string' }, status: { type: 'string' }, detail: { type: 'string' }, decision: { type: 'string', default: 'approve' }, comment: { type: 'string' },
    steps: { type: 'string' }, sha256: { type: 'string' }, new: { type: 'boolean', default: false },
    step: { type: 'string' }, remove: { type: 'boolean', default: false }, dir: { type: 'string' },
  } });
  const split = (s) => (s || '').split(',').map((x) => x.trim()).filter(Boolean);
  if (action === 'add') {
    // onboard add <project> <repo>...: the same as init --project <project> --add <repo>,...
    if (positionals.length < 2) throw new UsageError('onboard add <project> <repo>...');
    values.project = positionals[0];
    values.add = [values.add, ...positionals.slice(1)].filter(Boolean).join(',');
    action = 'init';
  }

  if (action === 'preflight') {
    // Before onboarding starts: what it needs (the pinned engines) and what the org recommends (companion plugins),
    // so the human can install them first. Reads only; nothing is installed or written. A plugin cannot install
    // another plugin, so missing companions come with the commands the human runs, then a new session.
    const project = values.project ? pp.assertProjectName(values.project) : null;
    const exists = project ? fs.existsSync(pp.onboardingStatePath(root, project)) : false;
    const saved = exists ? pp.loadOnboarding(root, project).configSources ?? {} : {};
    const effective = await resolveConfig({ projectRoot: root, flag: values['org-config'] ?? saved.orgConfig, userConfigPath: values['user-org-config'] ?? saved.userOrgConfig });
    const config = effective.config;
    const enginesDir = engines.engineDataDir(sharedDataDir());
    const pins = engineInstall.enginePins();
    const keyOf = Object.fromEntries(Object.entries(engines.ENGINE_KEYS).flatMap(([k, ids]) => ids.map((id) => [id, k])));
    const engineList = Object.values(pins).map((pin) => {
      const setting = engines.settingOf(config, keyOf[pin.id]);
      return { id: pin.id, version: pin.version, status: setting === 'off' ? 'off' : engineInstall.installed(enginesDir, pin) ? 'present' : 'will-install' };
    });
    const companions = companionStatus(config, runtime(), process.env, root);
    const state = exists ? pp.loadOnboarding(root, project) : null;
    const blocked = requiredCompanionsProblem(config, runtime(), process.env, root);
    out({ ...(project ? { project } : {}), engines: engineList, companions: companions.plugins, missingCompanions: companions.missing, unknownCompanions: companions.unknown,
      ...(blocked ? { blocked: true, requiredCompanions: companions.required, blockedReason: blocked } : {}),
      ...(state ? { onboarding: { status: state.status, next: pp.nextStep(state) } } : {}),
      note: blocked
        ? 'stop: onboarding cannot start until the required companion plugins are installed. Show the human blockedReason (the install steps for this runtime), then have them restart the CLI and run the same onboard command: it resumes. Do not continue without them'
        : companionNote(companions) });
    if (blocked) process.exitCode = 1;
    return;
  }

  if (action === 'init') {
    const project = pp.assertProjectName(values.project);
    const exists = fs.existsSync(pp.onboardingStatePath(root, project));
    const adding = !!(values.add || values['add-new']);
    if (values.all && (values.repos || adding)) throw new UsageError('--all takes every git repo in the workspace: do not combine it with --repos, --add or --add-new');
    if (values.add && values['add-new']) throw new UsageError('use --add <repos> or --add-new, not both');
    if (values.exclude && !values.all && !values['add-new'] && !exists) throw new UsageError('--exclude goes with --all or --add-new (the folders to leave out)');
    if (exists && !values.restart && !values.refresh && !values.recheck && !adding) {
      // The same init command resumes: no state is rewritten (a CLI other than the one that started it can resume it). A different repo list needs --restart.
      let state = pp.loadOnboarding(root, project);
      const repos = split(values.repos);
      const same = !repos.length || (repos.length === state.repos.length && repos.every((r) => state.repos.includes(r)));
      if (!same) throw new Error(`project ${project} is already being onboarded with repos ${state.repos.join(', ')}: resume with the same repos (or none), add repos with "onboard init --add <repo>", refresh with "onboard init --refresh", or start over with --restart`);
      if (values.all) throw new Error(`project ${project} is already being onboarded: new repos of an --all project are added with "onboard init --project ${project} --add-new"; start over with --restart`);
      if (values.exclude) {
        state.exclude = [...new Set([...(state.exclude ?? []), ...split(values.exclude)])].sort();
        state = pp.saveOnboarding(root, state);
      }
      assertRequiredCompanions(onboardEffective(root, project)?.config ?? null, root, `onboarding ${project} cannot continue`);
      const engineSetup = await ensureEnginesFor(onboardEffective(root, project)?.config ?? null, `resuming onboarding ${project} (onboard init)`);
      const interrupted = pp.ONBOARD_STEPS.filter((s) => state.steps[s]?.status === 'running');
      out({ project, resumed: true, status: state.status, profileDir: state.profileDir, repos: state.repos, missing: state.missing, repoStatus: state.repoStatus,
        ...(interrupted.length ? { interrupted } : {}), warnings: engineSetup.warnings, engineInstall: engineSetup.engines, next: pp.nextStep(state) });
      return;
    }
    // --recheck, --refresh and --add continue with the org config sources onboarding started with, unless replaced:
    // re-resolving without them could drop the approver list and the compliance frameworks.
    const saved = (values.recheck || values.refresh || adding) && exists ? pp.loadOnboarding(root, project).configSources ?? {} : {};
    const sources = { orgConfig: values['org-config'] ?? saved.orgConfig, userOrgConfig: values['user-org-config'] ?? saved.userOrgConfig };
    const effective = await resolveConfig({ projectRoot: root, flag: sources.orgConfig, userConfigPath: sources.userOrgConfig });
    assertValid('effective-config.schema.json', effective, 'effective-config');
    const config = effective.config;
    const rememberedOrg = rememberOrgFlag(root, values['org-config'], effective);
    assertRequiredCompanions(config, root, `onboarding ${project} cannot start`);
    // Adding repos one at a time: decide first what is added, so a no-op or a missing folder changes and installs nothing.
    let plan = null;
    if (adding) {
      const profileDir = exists ? pp.loadOnboarding(root, project).profileDir : pp.profileDirFor(root, project, { explicit: values['profile-dir'], config });
      const manifest = readJsonIfExists(path.join(profileDir, pp.MANIFEST));
      if (!exists && !manifest) throw new Error(`project ${project} is not onboarded in this workspace and ${profileDir} holds no approved profile to add to: onboard it first (onboard init --project ${project} --repos <a>)`);
      const before = exists ? pp.loadOnboarding(root, project) : null;
      const known = before?.repos ?? manifest.repos.map((r) => r.name);
      const left = [...new Set([...(before?.exclude ?? []), ...split(values.exclude)])].sort();
      const wanted = values['add-new']
        ? workspaceLib.discoverRepos(root, { exclude: left, config }).repos.filter((r) => !known.includes(r))
        : split(values.add);
      const already = wanted.filter((r) => known.includes(r));
      const fresh = [...new Set(wanted.filter((r) => !known.includes(r)))];
      const missing = fresh.filter((r) => !fs.existsSync(path.join(root, r, '.git')));
      if (missing.length) {
        out({ project, added: [], already, missing, error: `${missing.join(', ')}: no git repo with that name in the workspace ${root}; nothing was cloned or changed. Clone it side by side with the others, then add it again` });
        process.exitCode = 1;
        return;
      }
      if (!fresh.length) {
        if (before && values.exclude) pp.saveOnboarding(root, Object.assign(before, { exclude: left }));
        out({ project, added: [], already, note: already.length ? `${already.join(', ')} ${already.length > 1 ? 'are' : 'is'} already onboarded: nothing to do` : 'no new repos in the workspace: nothing to do' });
        return;
      }
      plan = { fresh, already, profileDir, manifest, left };
    }
    // --all: which repos, before anything is installed or written.
    const found = values.all && !values.recheck && !values.refresh ? workspaceLib.discoverRepos(root, { exclude: split(values.exclude), config }) : null;
    if (found && !found.repos.length) throw new Error(`--all found no git repos side by side in ${root}${found.skipped.length ? ` (skipped: ${found.skipped.map((x) => `${x.name}: ${x.reason}`).join('; ')})` : ''}`);
    // Onboarding uses both engines (system-index): install them first, at the plugin's pins (ADR-030).
    const engineSetup = await ensureEnginesFor(config, `onboarding ${project} (onboard init)`);
    const keepSources = (st0) => {
      const cs = Object.fromEntries(Object.entries(sources).filter(([, v]) => v));
      if (Object.keys(cs).length) st0.configSources = cs;
      else delete st0.configSources;
      return pp.saveOnboarding(root, st0);
    };
    let state;
    if (values.recheck) {
      state = keepSources(pp.recheckRepos(root, pp.loadOnboarding(root, project)));
    } else if (plan) {
      // The profile of an approved project in a workspace that did not onboard it starts from the profile.
      let base = exists ? pp.loadOnboarding(root, project) : pp.createOnboarding(root, { project, repos: plan.manifest.repos.map((r) => r.name), profileDir: plan.profileDir, force: true });
      if (!exists) base = pp.markApproved(base, plan.manifest);
      const approved = exists ? base.status === 'approved' : true;
      if (plan.left.length) base.exclude = plan.left.filter((r) => !plan.fresh.includes(r));
      const r = pp.addRepos(root, base, plan.fresh, { approved });
      state = keepSources(r.state);
      writeJson(path.join(pp.onboardingDir(root, project), 'effective-config.json'), effective);
      out({ project, profileDir: state.profileDir, added: r.added, already: plan.already, refresh: state.refresh ?? [], repos: state.repos, repoStatus: state.repoStatus,
        note: `only ${r.added.join(', ')} ${r.added.length > 1 ? 'are' : 'is'} read; the system index, links and flows run again over all ${state.repos.length} repos, then G0 shows the new repos and the changed links`,
        warnings: [...effective.warnings, ...engineSetup.warnings], engineInstall: engineSetup.engines, next: pp.nextStep(state) });
      return;
    } else if (values.refresh) {
      const profileDir = exists ? pp.loadOnboarding(root, project).profileDir : pp.profileDirFor(root, project, { explicit: values['profile-dir'], config });
      const warnings = values.fetch ? fetchRepos(root, profileDir) : [];
      const status = pp.profileStatus(profileDir, { workspace: root, expectedRepos: config.projects?.[project]?.repos ?? [] });
      const manifest = readJsonIfExists(path.join(profileDir, pp.MANIFEST));
      if (!manifest) throw new Error(`no approved profile in ${profileDir} to refresh: onboard the project first`);
      const repos = [...status.stale.map((x) => x.repo), ...status.newRepos, ...split(values.repos)];
      if (!repos.length && status.current) { out({ project, current: true, refresh: [], warnings, engineInstall: engineSetup.engines, note: 'the profile is current: nothing to refresh' }); return; }
      state = exists ? pp.loadOnboarding(root, project)
        : pp.markApproved(pp.createOnboarding(root, { project, repos: manifest.repos.map((r) => r.name), profileDir, force: true }), manifest);
      if (repos.length) state = pp.startRefresh(root, state, repos);
      else {
        // No stale or new repo (a profile file changed, or G0 is not approved): only G0 is presented again.
        state.steps['gate:G0'] = { status: 'pending', attempts: state.steps['gate:G0']?.attempts ?? 0, updatedAt: new Date().toISOString() };
        state.status = 'running';
        state = pp.saveOnboarding(root, state);
      }
      state = keepSources(state);
      writeJson(path.join(pp.onboardingDir(root, project), 'effective-config.json'), effective);
      out({ project, profileDir, refresh: state.refresh ?? [], reasons: status.reasons, warnings, engineInstall: engineSetup.engines, next: pp.nextStep(state) });
      return;
    } else {
      const profileDir = pp.profileDirFor(root, project, { explicit: values['profile-dir'], config });
      const repos = found ? found.repos : split(values.repos);
      state = keepSources(pp.createOnboarding(root, { project, repos: repos.length ? repos : config.projects?.[project]?.repos ?? [], profileDir, force: values.restart,
        ...(found ? { all: true, exclude: found.excluded.map((x) => x.name), skipped: found.skipped } : {}) }));
      if (found) {
        writeJson(path.join(pp.onboardingDir(root, project), 'effective-config.json'), effective);
        out({ project, all: true, profileDir: state.profileDir, repos: state.repos, missing: state.missing, excluded: found.excluded, skipped: found.skipped, repoStatus: state.repoStatus,
          note: 'every git repo side by side was taken (the org knowledge repo too, unless excluded); the plugin\'s own checkout and folders that are not git repos were skipped',
          approvers: config.projects?.[project]?.approvers ?? [], complianceFrameworks: config.compliance?.frameworks ?? [], conflicts: effective.conflicts, warnings: [...effective.warnings, ...engineSetup.warnings], engineInstall: engineSetup.engines, next: pp.nextStep(state),
      ...(rememberedOrg ? { orgConfigRemembered: rememberedOrg.ref } : {}) });
        return;
      }
    }
    writeJson(path.join(pp.onboardingDir(root, project), 'effective-config.json'), effective);
    out({ project, profileDir: state.profileDir, repos: state.repos, missing: state.missing, approvers: config.projects?.[project]?.approvers ?? [],
      complianceFrameworks: config.compliance?.frameworks ?? [], conflicts: effective.conflicts, warnings: [...effective.warnings, ...engineSetup.warnings], engineInstall: engineSetup.engines, next: pp.nextStep(state),
      ...(rememberedOrg ? { orgConfigRemembered: rememberedOrg.ref } : {}) });
    return;
  }


  if (action === 'facts' && values.dir) {
    // Standalone: the facts of any repo folder, printed (nothing written).
    const dir = path.resolve(root, values.dir);
    out(assertValid('repo-facts.schema.json', repoFacts(dir, { repo: path.basename(dir) }), 'repo facts'));
    return;
  }
  const project = positionals[0];
  if (!project) throw new UsageError(usage);
  if (action === 'stale') {
    let profileDir = values['profile-dir'] ? path.resolve(root, values['profile-dir']) : null;
    let config = null;
    if (!profileDir) {
      const state = pp.loadOnboarding(root, project);
      profileDir = state.profileDir;
      config = onboardEffective(root, project)?.config;
    }
    const warnings = values.fetch ? fetchRepos(root, profileDir) : [];
    out({ project, profileDir, ...pp.profileStatus(profileDir, { workspace: root, expectedRepos: config?.projects?.[project]?.repos ?? [] }), warnings });
    return;
  }
  // In a workspace that did not onboard the project (its profile comes from the knowledge repo), the developer
  // profiles and convention lookups work from the approved profile alone.
  if (['agents', 'convention'].includes(action) && values['profile-dir'] && !fs.existsSync(pp.onboardingStatePath(root, pp.assertProjectName(project)))) {
    const dir = path.resolve(root, values['profile-dir']);
    const manifest = assertValid('project-profile.schema.json', readJson(path.join(dir, pp.MANIFEST)), pp.MANIFEST);
    if (action === 'agents') {
      const r = pp.writeDevelopers({ root, profileDir: dir, project, repos: manifest.repos.map((x) => x.name), config: null });
      out({ ...r, agents: manifest.repos.map((x) => impact.developerRole(x.name)) });
      if (r.errors.length) process.exitCode = 1;
    } else {
      conventionOut(dir, positionals, values);
    }
    return;
  }
  const state = pp.loadOnboarding(root, project);
  const config = onboardEffective(root, project)?.config;
  const dir = state.profileDir;

  if (action === 'status' || action === 'next') {
    const errors = onboardGateErrors(state, config);
    const drift = state.all ? workspaceLib.workspaceDrift(root, state, config) : null;
    out({ project, status: state.status, profileDir: dir, ...(state.all ? { all: true } : {}), repos: state.repos, missing: state.missing, refresh: state.refresh ?? [], next: pp.nextStep(state),
      repoStatus: state.repoStatus,
      ...(drift ? { newRepos: drift.newRepos, excluded: drift.excluded, ...(state.skipped?.length ? { skipped: state.skipped } : {}),
        ...(drift.newRepos.length ? { newReposNote: `onboard them with "onboard init --project ${project} --add-new" (or --add <repo> one at a time)` } : {}) } : {}),
      steps: pp.ONBOARD_STEPS.map((s) => ({ step: s, status: state.steps[s]?.status ?? 'pending', ...(state.steps[s]?.error ? { error: state.steps[s].error } : {}), ...(state.steps[s]?.runtime ? { runtime: state.steps[s].runtime } : {}) })),
      smoke: state.smoke ?? {}, snapshots: state.snapshots ?? {}, ...(action === 'status' ? { gateErrors: errors } : {}) });
  } else if (action === 'step') {
    const [, step, status] = positionals;
    if (!['pending', 'running', 'done', 'failed', 'skipped'].includes(status)) throw new UsageError('onboard step <project> <step> pending|running|done|failed|skipped [--error msg]');
    const name = pp.stepName(step);
    if (name === 'gate:G0' && status === 'done' && !(ap.explain(dir, 'G0').record?.decision === 'approve')) throw new Error('Cannot mark gate:G0 done: record the decision with "onboard approve"');
    if (name === 'repos' && status === 'done' && state.missing.length) throw new Error(`Cannot mark repos done: missing ${state.missing.join(', ')}`);
    if (name === 'smoke' && status === 'skipped') throw new Error('Cannot skip smoke: attempt it per repo and record each result with "onboard smoke" (a failed result does not block G0)');
    const s = pp.updateStep(root, project, name, status, { error: values.error });
    out({ project, step: name, status, next: pp.nextStep(s) });
  } else if (action === 'snapshot') {
    // Pin what the readers inspect: each repo's default-branch commit, in its clean checkout or a detached worktree.
    if (values.remove) {
      const removed = pp.removeSnapshots(state);
      pp.saveOnboarding(root, state);
      out({ project, removed });
      return;
    }
    const repos = positionals.length > 1 ? positionals.slice(1) : pp.workRepos(state).filter((r) => pp.needsRead(state, r));
    for (const r of repos) if (!state.repos.includes(r)) throw new UsageError(`repo must be one of: ${state.repos.join(', ')}`);
    const warnings = values.fetch ? repos.flatMap((r) => fetchDefault(path.join(state.workspace, r), r)) : [];
    state.snapshots ??= {};
    for (const r of repos) {
      const branch = readJsonIfExists(pp.repoMapFile(dir, r))?.defaultBranch;
      state.snapshots[r] = pp.takeSnapshot(root, project, path.join(state.workspace, r), r, { branch });
    }
    pp.markRepos(state, repos, 'snapshot');
    pp.saveOnboarding(root, state);
    out({ project, snapshots: Object.fromEntries(repos.map((r) => [r, state.snapshots[r]])), warnings });
  } else if (action === 'facts') {
    // Step read-repos, script first: parse each repo's snapshot into facts the repo-reader reads instead of raw files.
    const repos = positionals.length > 1 ? positionals.slice(1) : pp.workRepos(state).filter((r) => pp.needsRead(state, r));
    const written = {};
    for (const r of repos) {
      if (!state.repos.includes(r)) throw new UsageError(`repo must be one of: ${state.repos.join(', ')}`);
      const snap = state.snapshots?.[r];
      if (!snap) throw new Error(`no snapshot of ${r}: run "onboard snapshot ${project}" first`);
      pp.verifySnapshot(snap);
      const facts = assertValid('repo-facts.schema.json', repoFacts(snap.path, { repo: r, defaultBranch: snap.branch }), `facts of ${r}`);
      writeJson(factsFile(root, project, r), facts);
      written[r] = { file: factsFile(root, project, r), commit: facts.commit, snapshot: snap.path, ciChecks: facts.repoMap.ciChecks.length, openapi: facts.openapi.length, nx: !!facts.nx };
    }
    pp.markRepos(state, repos, 'facts');
    pp.saveOnboarding(root, state);
    out({ project, facts: written });
  } else if (action === 'system-index') {
    // Step system-map, script first: tool graphs, contracts and the dependency index into system-map.json.
    // The system index covers every repo. Repos outside this round (already read, or onboarded earlier) have no snapshot or
    // facts any more, so they are rebuilt at the commit they were read at, by script: no reader runs again.
    for (const r of state.repos) {
      if (pp.needsRead(state, r) || (state.snapshots?.[r] && readJsonIfExists(factsFile(root, project, r)))) continue;
      const recorded = readJsonIfExists(pp.repoMapFile(dir, r))?.recorded;
      if (!recorded?.commit) continue;
      state.snapshots ??= {};
      state.snapshots[r] = pp.takeSnapshot(root, project, path.join(state.workspace, r), r, { branch: readJsonIfExists(pp.repoMapFile(dir, r))?.defaultBranch, commit: recorded.commit });
      writeJson(factsFile(root, project, r), assertValid('repo-facts.schema.json', repoFacts(state.snapshots[r].path, { repo: r, defaultBranch: state.snapshots[r].branch }), `facts of ${r}`));
      pp.saveOnboarding(root, state);
    }
    const repos = state.repos.map((r) => {
      const snap = state.snapshots?.[r];
      const facts = readJsonIfExists(factsFile(root, project, r));
      if (!snap || !facts) throw new Error(`${r}: run "onboard snapshot ${project}" and "onboard facts ${project}" first`);
      if (facts.commit !== snap.commit) throw new Error(`facts of ${r} are from ${facts.commit}, the snapshot is ${snap.commit}: run "onboard facts ${project} ${r}" again`);
      pp.verifySnapshot(snap);
      return { name: r, dir: snap.path, facts };
    });
    const mapFile = path.join(dir, 'system-map.json');
    await ensureEnginesFor(config, `onboard system-index ${project}`);
    const plan = enginePlan(config);
    const { index, systemMap } = buildSystemIndex({ project, repos, existing: readJsonIfExists(mapFile), engines: plan });
    const reportArgs = [path.join(pp.onboardingDir(root, project), engines.REPORT_FILE), { kind: 'onboarding', id: project }, plan, null];
    stopOnEngineFailure(plan, `onboard system-index ${project} (step system-map)`, reportArgs);
    writeJson(path.join(dir, 'system-index.json'), assertValid('system-index.schema.json', index, 'system-index.json'));
    writeJson(mapFile, assertValid('system-map.schema.json', systemMap, 'system-map.json'));
    const engineReport = writeEngineReport(...reportArgs);
    out({ project, systemIndex: path.join(dir, 'system-index.json'), systemMap: mapFile, tools: index.tools, engines: index.engines, ...(engineReport ? { engineReport } : {}),
      counts: { contracts: systemMap.contracts.length, calls: systemMap.calls.length, dependencyIndex: systemMap.dependencyIndex.length, clientMethods: index.clientMethods.length, routes: (systemMap.routes ?? []).length, flows: systemMap.flows.length, uiFlows: (index.uiFlows ?? []).length, engineConflicts: (index.engineConflicts ?? []).length },
      next: 'system-mapper adds the user flows and their entry points' });
  } else if (action === 'record-repo') {
    const repo = positionals[1];
    if (!state.repos.includes(repo)) throw new UsageError(`repo must be one of: ${state.repos.join(', ')}`);
    const facts = readJsonIfExists(factsFile(root, project, repo));
    const recorded = pp.recordRepo(dir, state.workspace, repo, { snapshot: state.snapshots?.[repo], facts });
    pp.markRepos(state, [repo], 'read', { commit: recorded.commit });
    pp.saveOnboarding(root, state);
    out({ project, repo, file: pp.repoMapFile(dir, repo), recorded, repoStatus: state.repoStatus[repo] });
  } else if (action === 'check') {
    // --step <name>: only what exists by the end of that step (for example system-map before compliance).
    const errors = pp.checkProfileFiles(dir, { repos: state.repos, config, upTo: values.step });
    out({ valid: !errors.length, errors, files: pp.profileFiles(dir), ...(values.step ? { upTo: pp.stepName(values.step) } : {}) });
    if (errors.length) process.exitCode = 1;
  } else if (action === 'compliance') {
    const file = path.join(dir, 'compliance-profile.json');
    if (!config?.compliance?.frameworks?.length) { out({ frameworks: [], note: 'the org config sets no compliance frameworks' }); return; }
    const profile = assertValid('compliance-profile.schema.json', readJson(file), 'compliance-profile.json');
    const controls = pp.complianceControls(profile, config);
    writeJson(path.join(dir, 'compliance-controls.json'), controls);
    out({ file: path.join(dir, 'compliance-controls.json'), frameworks: controls.frameworks, agents: controls.agents, applicable: controls.applicable.length, notApplicable: controls.notApplicable.length });
  } else if (action === 'agents') {
    const r = pp.writeDevelopers({ root, profileDir: dir, project, repos: state.repos, config });
    if (!r.errors.length) { pp.markRepos(state, pp.workRepos(state), 'agents'); pp.saveOnboarding(root, state); }
    out({ ...r, agents: state.repos.map(impact.developerRole), next: 'run "profiles validate"; if the session does not list a new agent type, ask the human to reload agents (/agents) once' });
    if (r.errors.length) process.exitCode = 1;
  } else if (action === 'smoke') {
    const repo = positionals[1];
    if (!state.repos.includes(repo)) throw new UsageError(`repo must be one of: ${state.repos.join(', ')}`);
    if (!['passed', 'failed'].includes(values.status)) throw new UsageError('onboard smoke <project> <repo> --status passed|failed [--detail "..."]');
    state.smoke = { ...(state.smoke ?? {}), [repo]: { status: values.status, at: new Date().toISOString(), ...(values.detail ? { detail: values.detail } : {}) } };
    pp.saveOnboarding(root, state);
    out({ project, repo, smoke: state.smoke[repo] });
  } else if (action === 'gate') {
    const errors = onboardGateErrors(state, config);
    if (errors.length) {
      out({ ready: false, gate: 'G0', errors });
      process.exitCode = 1;
      return;
    }
    const approvers = config?.projects?.[project]?.approvers ?? [];
    const manifest = pp.buildManifest(dir, { project, repos: state.repos, approvers });
    const sha256 = pp.writeManifest(dir, manifest);
    const approved = ap.explain(dir, 'G0').record?.decision === 'approve';
    const controls = readJsonIfExists(path.join(dir, 'compliance-controls.json'));
    const found = profileLinks(dir, state.repos);
    const lastApproved = pp.lastApprovedData(dir);
    const org = orgProposal.prepareProposal(root, { project, repos: state.repos, links: found.links, sources: onboardEffective(root, project)?.sources });
    const result = {
      ready: true, gate: 'G0', artifact: path.join(dir, pp.MANIFEST), sha256, alreadyApproved: approved, approvers,
      diff: pp.manifestDiff(lastApproved, manifest),
      links: { total: found.links.length, corrected: found.applied.length, ...repoLinksLib.linksDiff(lastApproved?.links ?? [], found.links) },
      orgConfig: { kind: org.kind, ...(org.file ? { file: org.file } : {}), ...(org.ref ? { ref: org.ref }  : {}), changed: org.changed, proposalFile: org.proposalFile, diffFile: org.diffFile, diff: org.diff, instructions: org.instructions },
      repoStatus: state.repoStatus,
      repos: manifest.repos.map((r) => ({ name: r.name, commit: r.commit, ref: r.ref })),
      orgConfigGaps: Object.fromEntries(state.repos.map((r) => [r, readJson(pp.repoMapFile(dir, r)).orgConfigGaps.length])),
      smokeFailed: Object.entries(state.smoke ?? {}).filter(([, v]) => v.status === 'failed').map(([repo, v]) => ({ repo, detail: v.detail })),
      ...(controls ? { complianceControls: { applicable: controls.applicable.length, notApplicable: controls.notApplicable.length, agents: controls.agents } } : {}),
    };
    if (!approved) {
      state.pending = { sha256, ...(orgProposal.proposalDigest(root, project) ? { proposalSha256: orgProposal.proposalDigest(root, project) } : {}), createdAt: new Date().toISOString() };
      state.status = 'awaiting_approval';
      pp.saveOnboarding(root, state);
      result.instructions = `Review ${path.join(dir, pp.MANIFEST)} and the profile files, then run: node ${path.join(PLUGIN_ROOT, 'bin', 'brief2app.mjs')} onboard approve ${project} [--decision approve|approve_with_changes|reject] [--steps <steps to re-run>] [--comment "..."]`;
    }
    out(result);
  } else if (action === 'approve') {
    if (!['approve', 'approve_with_changes', 'reject'].includes(values.decision)) throw new UsageError('--decision approve|approve_with_changes|reject');
    const steps = split(values.steps).map(pp.stepName);
    if (values.decision === 'approve_with_changes' && !steps.length) throw new UsageError('approve_with_changes needs --steps <the steps to re-run, e.g. read-repos,system-map>');
    const identity = ap.approverIdentity();
    const denied = pp.approverError(identity, config?.projects?.[project]?.approvers ?? []);
    if (denied) throw new Error(denied);
    if (values.decision !== 'reject') {
      const errors = onboardGateErrors(state, config);
      if (errors.length) throw new Error(`G0 cannot be approved:\n  - ${errors.join('\n  - ')}`);
    }
    const manifestFile = path.join(dir, pp.MANIFEST);
    if (!fs.existsSync(manifestFile)) throw new Error(`run "onboard gate ${project}" first`);
    // The manifest must still describe the profile on disk: re-check it before binding the decision.
    const manifest = pp.buildManifest(dir, { project, repos: state.repos, approvers: config?.projects?.[project]?.approvers ?? [] });
    if (JSON.stringify(manifest) !== JSON.stringify(readJson(manifestFile))) throw new Error(`the profile changed since "onboard gate": run it again to review the new revision`);
    // The org config proposal is outside the profile folder: it must be the one G0 showed, or approval would write something nobody reviewed.
    if (values.decision === 'approve' && state.pending?.proposalSha256 && state.pending.proposalSha256 !== orgProposal.proposalDigest(root, project)) {
      throw new Error(`the org config proposal changed since "onboard gate": run it again to review the new proposal`);
    }
    const rec = ap.recordDecision(dir, { gate: 'G0', decision: values.decision, comments: values.comment, approver: identity,
      data: { ...pp.approvalData(manifest, { links: profileLinks(dir, state.repos).links }), ...(steps.length ? { rerun: steps } : {}) }, expectedSha256: values.sha256 ?? state.pending?.sha256 });
    delete state.pending;
    let orgConfig;
    if (values.decision === 'approve') {
      state.status = 'approved';
      state.steps['gate:G0'] = { status: 'done', attempts: (state.steps['gate:G0']?.attempts ?? 0) + 1, updatedAt: new Date().toISOString(), runtime: runtime().id };
      for (const r of pp.workRepos(state)) pp.markRepos(state, [r], 'done', { commit: manifest.repos.find((x) => x.name === r)?.commit });
      delete state.refresh;
      orgConfig = orgProposal.applyProposal(root, project);
    } else if (values.decision === 'approve_with_changes') {
      pp.resetSteps(state, steps);
      state.status = 'running';
    } else state.status = 'rejected';
    pp.saveOnboarding(root, state);
    out({ ...rec, next: pp.nextStep(state), ...(orgConfig ? { orgConfig } : {}), repoStatus: state.repoStatus });
  } else if (action === 'links') {
    const found = profileLinks(dir, state.repos);
    out({ project, repos: state.repos, ...found, next: found.errors.length ? 'fix the link corrections of the system mapper' : null });
    if (found.errors.length) process.exitCode = 1;
  } else if (action === 'org-config') {
    const found = profileLinks(dir, state.repos);
    if (found.errors.length) throw new Error(`the repo links have errors:\n  - ${found.errors.join('\n  - ')}`);
    const org = orgProposal.prepareProposal(root, { project, repos: state.repos, links: found.links, sources: onboardEffective(root, project)?.sources });
    out({ project, ...org, note: 'a proposal only: a local org config is updated in place after G0 is approved; brief2app never pushes' });
  } else if (action === 'convention') conventionOut(dir, positionals, values);
  else throw new UsageError(usage);
};
