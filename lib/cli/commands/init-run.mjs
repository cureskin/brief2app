import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { assertValid } from '../../util/validate.mjs';
import { resolveConfig, parseYamlSafe } from '../../core/config/resolve.mjs';
import * as st from '../../core/run/state.mjs';
import { writeJson, logEvent } from '../../util/fsutil.mjs';
import { companionWarnings } from '../../core/setup/companions.mjs';
import * as pp from '../../core/project/project-profile.mjs';
import { runtime } from '../../hosts/index.mjs';
import { writeRunBin } from '../../core/run/run-bin.mjs';
import { sessionStart as startSession } from '../../core/setup/session-start.mjs';
import * as setup from '../../core/setup/setup-migrate.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, fetchRepos, order } from '../shared/run-context.mjs';
import { assertRequiredCompanions, rememberOrgFlag } from '../shared/org-config.mjs';
import { ensureEnginesFor } from '../shared/engines.mjs';
import { out, projectRoot } from '../shared/io.mjs';

/** init-run --project: the approved, current profile, or an error with the reasons and how to refresh it. */
function existingProfile(root, values, config) {
  const project = pp.assertProjectName(values.project);
  let onboardingDir;
  try { onboardingDir = pp.loadOnboarding(root, project).profileDir; } catch { /* a profile from the org knowledge repo */ }
  const profileDir = pp.profileDirFor(root, project, { explicit: values['profile-dir'] || onboardingDir, config });
  const warnings = values.fetch ? fetchRepos(root, profileDir) : [];
  const status = pp.profileStatus(profileDir, { workspace: root, expectedRepos: config.projects?.[project]?.repos ?? [] });
  // A profile folder of another project (projects can share repos) is never accepted under this project's name.
  if (status.project && status.project !== project) {
    throw new Error(`project ${project}: the profile in ${profileDir} is the approved profile of project ${status.project}, not ${project}; pass the profile folder of ${project} (--profile-dir) or onboard it first`);
  }
  if (!status.current) {
    throw new Error(`project ${project}: the project profile is not approved and current, so brief2app cannot run in existing-project mode:\n  - ${status.reasons.join('\n  - ')}\n`
      + `Refresh it with /brief2app:onboard ${project} --refresh (re-reads only the stale or new repos, then G0), or onboard it first.`);
  }
  return { project, profileDir, moved: status.moved, warnings };
}

export const meta = {
  name: 'init-run',
  usage: [
    'init-run --brief <file> [--org-config <ref>] [--headless] [--project <name> [--profile-dir <dir>] [--fetch]]   (--project: existing-project mode; needs an approved, current profile)',
  ],
};

export const run = async (argv) => {
  const { values } = parseArgs({ args: argv, options: {
    brief: { type: 'string' }, 'org-config': { type: 'string' }, 'user-org-config': { type: 'string' }, 'user-self-improve': { type: 'string' },
    headless: { type: 'boolean', default: false }, title: { type: 'string' }, session: { type: 'string' },
    project: { type: 'string' }, 'profile-dir': { type: 'string' }, fetch: { type: 'boolean', default: false },
  } });
  if (!values.brief) throw new UsageError('init-run --brief <file> is required');
  if (values['profile-dir'] && !values.project) throw new UsageError('--profile-dir needs --project');
  const root = projectRoot();
  const assertNoActiveRun = () => {
    const active = st.getActiveRun(root);
    if (active && fs.existsSync(st.runDir(root, active))) {
      const s = st.loadState(st.runDir(root, active));
      if (!['done', 'rejected', 'failed'].includes(s.status)) throw new Error(`Run ${active} is still active (${s.status}). Resume it with --resume ${active}, or finish it first.`);
    }
  };
  assertNoActiveRun(); // fail fast before resolving config
  const briefFile = path.resolve(root, values.brief);
  const text = fs.readFileSync(briefFile, 'utf8');
  let preferences;
  let briefCompliance;
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fm) ({ preferences, compliance: briefCompliance } = parseYamlSafe(fm[1], 'brief frontmatter'));
  const title = values.title || (text.match(/^#\s+(.+)$/m)?.[1] ?? path.basename(briefFile).replace(/\.[^.]+$/, ''));
  const brief = assertValid('brief.schema.json', { title: title.slice(0, 200), text, source: path.relative(root, briefFile), ...(preferences ? { preferences } : {}), ...(briefCompliance ? { compliance: briefCompliance } : {}), version: 1 }, 'brief');
  const effective = await resolveConfig({ projectRoot: root, flag: values['org-config'], userConfigPath: values['user-org-config'], userSelfImprove: values['user-self-improve'], briefPreferences: preferences });
  assertValid('effective-config.schema.json', effective, 'effective-config');
  const rememberedOrg = rememberOrgFlag(root, values['org-config'], effective);
  assertRequiredCompanions(effective.config, root, 'no new run');
  const setupGate = await setup.gate({ root, config: effective.config });
  if (setupGate.why) throw new Error(`no new run: ${setupGate.why}`);
  // Existing-project mode: only with an approved, current project profile (G0); otherwise refresh it first.
  const existing = values.project ? existingProfile(root, values, effective.config) : null;
  // Existing projects use the engines (impact analyze needs codegraph): install them first, before the run exists.
  const engineSetup = existing ? await ensureEnginesFor(effective.config, 'an existing-project run (init-run --project)', { required: ['impact'] }) : null;
  const { runId, dir } = st.withProjectLock(root, () => {
    assertNoActiveRun(); // recheck under the lock
    const run = st.createRun(root, { headless: values.headless, activate: false });
    try {
      writeJson(artifactPath(run.dir, 'brief.json'), brief);
      writeJson(path.join(run.dir, 'effective-config.json'), effective);
      st.recordArtifact(run.dir, 'brief', 'artifacts/brief.json');
      st.recordArtifact(run.dir, 'effective-config', 'effective-config.json');
      if (existing) {
        const s = st.loadState(run.dir);
        st.saveState(run.dir, Object.assign(s, { mode: 'existing', project: existing.project, profileDir: existing.profileDir }));
        fs.copyFileSync(path.join(existing.profileDir, pp.MANIFEST), artifactPath(run.dir, 'project-profile.json'));
        st.recordArtifact(run.dir, 'project-profile', 'artifacts/project-profile.json');
        // The org's frameworks apply by default: the officer starts from the profile's app facts.
        const cp = path.join(existing.profileDir, 'compliance-profile.json');
        if (fs.existsSync(cp)) {
          fs.copyFileSync(cp, artifactPath(run.dir, 'compliance-profile.json'));
          st.recordArtifact(run.dir, 'compliance-profile', 'artifacts/compliance-profile.json', { dependsOn: ['brief', 'effective-config'] });
          existing.complianceProfile = 'copied from the project profile';
        } else {
          // Onboarding had no frameworks, so it wrote no compliance profile: a framework added since (org config
          // or the brief's extraFrameworks) needs the app facts collected with the questionnaire first.
          existing.complianceProfile = 'none in the project profile: when the compliance step runs, collect the app facts with the questionnaire';
        }
      }
      st.acquireLock(run.dir, { session: st.sessionId(values.session), runtime: runtime().id });
      writeRunBin(run.dir, { projectRoot: root });
      st.updateStep(run.dir, 'intake', 'done');
    } catch (err) {
      fs.rmSync(run.dir, { recursive: true, force: true });
      throw err;
    }
    st.setActiveRun(root, run.runId); // publish only once intake is complete
    return run;
  });
  logEvent(path.join(dir, 'logs'), { runId, stage: 'intake', role: 'orchestrator', event: 'run-created', sources: effective.sources.map((s) => s.layer) });
  const agents = await startSession({ root, run: runId, config: effective.config, gate: setupGate, surface: 'init-run' });
  out({ runId, runDir: dir, bin: path.join(dir, 'bin', 'b2a'), conflicts: effective.conflicts, warnings: [...effective.warnings, ...(existing?.warnings ?? []), ...(engineSetup?.warnings ?? []), ...companionWarnings(effective.config, runtime(), process.env, root), ...agents.warnings], next: st.nextStep(st.loadState(dir), order(dir)),
    ...(rememberedOrg ? { orgConfigRemembered: rememberedOrg.ref } : {}),
    ...(existing ? { mode: 'existing', project: existing.project, profileDir: existing.profileDir, reposMoved: existing.moved, complianceProfile: existing.complianceProfile, engineInstall: engineSetup.engines } : {}) });
};
