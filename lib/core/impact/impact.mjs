// Change impact (blast radius) for existing projects: cross-checks of impact-report.json against the system map
// and the profile, the regression checks requirements must carry, what the plan must cover, the PR diff against
// the predicted impact, and open human PRs that touch the same files as a planned task.
import { execFileSync } from 'node:child_process';
import { matchPath } from '../../util/glob.mjs';

export const unitRepo = (unit) => unit.slice(0, unit.indexOf(':'));
export const unitPath = (unit) => unit.slice(unit.indexOf(':') + 1).split('#')[0];

const slug = (repo) => String(repo).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** `<repo>-developer` agent name for a repo folder name (kebab-case). */
export const developerRole = (repo) => `${slug(repo)}-developer`;

/** `<repo>-migration-developer`: the lane's developer for structural changes that keep behaviour (agents/delivery/migration-developer.md). */
export const migrationRole = (repo) => `${slug(repo)}-migration-developer`;

/** Agent names that belong to the plugin, so no repo may map to them (a repo named "migration" would be `migration-developer`). */
const RESERVED_ROLES = new Set(['developer', 'migration-developer']);

/** Repos whose folder names map to the same `<repo>-developer` or `<repo>-migration-developer` role (web-ui and web_ui; api and api-migration): one error per role. */
export function roleCollisions(repos) {
  const byRole = new Map();
  for (const r of new Set(repos)) for (const role of [developerRole(r), migrationRole(r)]) byRole.set(role, [...(byRole.get(role) ?? []), r]);
  const seen = new Set();
  return [...byRole].filter(([role, rs]) => (rs.length > 1 || RESERVED_ROLES.has(role)) && !seen.has(`${rs.join('|')}|${RESERVED_ROLES.has(role)}`) && seen.add(`${rs.join('|')}|${RESERVED_ROLES.has(role)}`))
    .map(([role, rs]) => (RESERVED_ROLES.has(role)
      ? `repo ${rs.join(', ')} would get the agent name ${role}, which is a brief2app profile: rename the repo folder`
      : `repos ${rs.join(', ')} would share the agent name ${role}: rename one repo folder (agent names are kebab-case)`));
}

/** Cross-checks the schema cannot express. `repos`: the profile's repo names. */
export function checkReport(report, { systemMap, repos = [] } = {}) {
  const errors = [];
  const reportRepos = new Map(report.repos.map((r) => [r.name, r]));
  const known = (name) => repos.includes(name) || reportRepos.get(name)?.new === true;
  for (const r of report.repos) {
    if (!repos.includes(r.name) && !r.new) errors.push(`repos: ${r.name} is not in the project profile (mark it "new": true if the request creates it, or refresh the profile)`);
    if (repos.includes(r.name) && r.new) errors.push(`repos: ${r.name} is marked new but is already in the project profile`);
  }
  const units = [
    ...report.touched.map((t, i) => [`touched[${i}]`, t.unit]),
    ...report.dependents.flatMap((d, i) => [[`dependents[${i}]`, d.unit], [`dependents[${i}].of`, d.of]]),
    ...(report.predictedFiles ?? []).map((u, i) => [`predictedFiles[${i}]`, u]),
  ];
  for (const [where, u] of units) if (!known(unitRepo(u))) errors.push(`${where}: ${u} names repo ${unitRepo(u)}, which is neither in the profile nor a new repo of the report`);
  const touched = new Set(report.touched.map((t) => t.unit));
  report.dependents.forEach((d, i) => { if (!touched.has(d.of)) errors.push(`dependents[${i}].of: ${d.of} is not a touched unit`); });
  for (const repo of new Set(report.touched.map((t) => unitRepo(t.unit)))) {
    if (!reportRepos.has(repo)) errors.push(`repos: ${repo} has touched units but is not listed under repos`);
  }
  // A dependent the change must edit (mayChange) and a predicted file are work in that repo too.
  const edited = [...report.dependents.filter((d) => d.mayChange).map((d) => d.unit), ...(report.predictedFiles ?? [])];
  for (const repo of new Set(edited.map(unitRepo))) {
    if (!reportRepos.has(repo)) errors.push(`repos: ${repo} has dependents marked mayChange or predicted files but is not listed under repos`);
  }
  const flows = new Map((systemMap?.flows ?? []).map((f) => [f.id, f]));
  const seen = new Set();
  for (const f of report.flowsAtRisk) {
    if (seen.has(f.id)) errors.push(`flowsAtRisk: ${f.id} is listed twice`);
    seen.add(f.id);
    if (systemMap && !flows.has(f.id)) errors.push(`flowsAtRisk: ${f.id} is not a flow of the system map`);
  }
  const gapIds = new Set();
  for (const g of report.gaps) {
    if (gapIds.has(g.id)) errors.push(`gaps: ${g.id} is listed twice`);
    gapIds.add(g.id);
    if (!reportRepos.has(g.repo)) errors.push(`gaps: ${g.id} names repo ${g.repo}, which is not under repos`);
  }
  return errors;
}

/** Per repo, the paths the change is predicted to edit: touched units, dependents marked mayChange, predictedFiles. */
export function predictedPaths(report) {
  const out = new Map();
  const add = (u) => {
    const repo = unitRepo(u);
    if (!out.has(repo)) out.set(repo, []);
    out.get(repo).push(unitPath(u));
  };
  for (const t of report.touched) add(t.unit);
  for (const d of report.dependents) if (d.mayChange) add(d.unit);
  for (const u of report.predictedFiles ?? []) add(u);
  return out;
}

/** Changed files of `repo` (repo-relative) that the report did not predict. */
export function outsideImpact(report, repo, changedFiles) {
  const paths = predictedPaths(report).get(repo) ?? [];
  return changedFiles.filter((f) => !paths.some((p) => matchPath(p, f)));
}

const originFlows = (origin) => (/^impact:(.+)$/.exec(origin ?? '')?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Every flow at risk needs a `must` requirement with origin impact:<FLOW-ID> (one regression check per flow).
 * A should, could or wont requirement is not delivered for sure, so it does not count.
 */
export function regressionErrors(report, requirements) {
  const covered = new Set((requirements?.requirements ?? []).filter((r) => r.priority === 'must').flatMap((r) => originFlows(r.origin)));
  return report.flowsAtRisk.filter((f) => !covered.has(f.id))
    .map((f) => `flow at risk ${f.id} (${f.name}) has no regression check: add a must requirement with origin impact:${f.id}`);
}

/** The repo a plan task works in: its owner role `<repo>-developer` or `<repo>-migration-developer`, else a `<repo>:` title prefix. */
export function taskRepo(task, repoNames) {
  const prefix = /^([A-Za-z0-9_.-]+):/.exec(task.title)?.[1];
  const byRole = repoNames.filter((r) => developerRole(r) === task.ownerRole || migrationRole(r) === task.ownerRole);
  // Two repos with one role (web-ui, web_ui) are refused at onboarding; if they still meet, the title decides.
  if (byRole.length === 1) return byRole[0];
  if (byRole.length > 1) return byRole.includes(prefix) ? prefix : null;
  return repoNames.includes(prefix) ? prefix : null;
}

const mentions = (text, id) => new RegExp(`(^|[^A-Za-z0-9-])${id}([^0-9]|$)`).test(text);

/**
 * The plan includes every repo the report names and a regression-test task per gap (task title names the gap id).
 * A refactor also needs a regression-test task per flow at risk (title names the flow id).
 */
export function planErrors(report, plan, { size } = {}) {
  const errors = [];
  const names = report.repos.map((r) => r.name);
  const tasks = plan.phases.flatMap((p) => p.tasks);
  const planned = new Set(tasks.map((t) => taskRepo(t, names)).filter(Boolean));
  for (const r of names) if (!planned.has(r)) errors.push(`impact report names repo ${r}, but no plan task works in it (owner ${developerRole(r)} or a title starting "${r}:")`);
  for (const g of report.gaps) if (!tasks.some((t) => mentions(t.title, g.id))) errors.push(`test gap ${g.id} (${g.target}) has no regression-test task: name ${g.id} in the task title`);
  if (size === 'refactor') {
    for (const f of report.flowsAtRisk) if (!tasks.some((t) => mentions(t.title, f.id))) errors.push(`refactor: flow at risk ${f.id} (${f.name}) needs a regression-test task first: name ${f.id} in its title`);
  }
  return errors;
}

/** Open human PRs whose changed files overlap a planned task's filesOwned in the same repo. */
export function humanPrOverlaps(plan, prs, repoNames) {
  const out = [];
  for (const t of plan.phases.flatMap((p) => p.tasks)) {
    const repo = taskRepo(t, repoNames);
    if (!repo) continue;
    for (const pr of prs.filter((p) => p.repo === repo)) {
      const files = pr.files.filter((f) => t.filesOwned.some((g) => matchPath(g, f)));
      if (files.length) out.push({ task: t.id, repo, pr: pr.number, url: pr.url, author: pr.author, title: pr.title, files });
    }
  }
  return out;
}

function runGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

/**
 * Open PRs by humans (GET-only gh): not on a b2a/ branch and not tracked as an agent PR.
 * `repos`: [{name, remote}] (remote owner/repo). Returns { prs, errors }.
 */
export function fetchHumanPrs(repos, { gh = runGh, trackedUrls = [] } = {}) {
  const prs = [];
  const errors = [];
  for (const r of repos) {
    if (!r.remote) { errors.push(`${r.name}: no remote (owner/repo) in its repo map`); continue; }
    let list;
    try {
      list = JSON.parse(gh(['pr', 'list', '--repo', r.remote, '--state', 'open', '--limit', '100', '--json', 'number,title,url,author,headRefName,files']));
    } catch (err) {
      errors.push(`${r.name}: gh pr list failed: ${String(err.message).split('\n')[0]}`);
      continue;
    }
    for (const p of list) {
      if (String(p.headRefName).startsWith('b2a/') || trackedUrls.includes(p.url)) continue;
      prs.push({ repo: r.name, remote: r.remote, number: p.number, title: p.title, url: p.url, author: p.author?.login ?? null, branch: p.headRefName, files: (p.files ?? []).map((f) => f.path) });
    }
  }
  return { prs, errors };
}

/**
 * The analyst adds judgement to the script's report but keeps what the script found: every touched unit and
 * dependent of `analysis` (artifacts/impact-analysis.json, the untouched script output) must still be in the report.
 */
export function analysisErrors(report, analysis) {
  if (!analysis) return [];
  const errors = [];
  const touched = new Set(report.touched.map((t) => t.unit));
  const deps = new Set(report.dependents.map((d) => `${d.unit}|${d.of}`));
  for (const t of analysis.touched) if (!touched.has(t.unit)) errors.push(`touched: ${t.unit} was found by "impact analyze" and may not be dropped (say why it is safe in its "why" instead)`);
  for (const d of analysis.dependents) if (!deps.has(`${d.unit}|${d.of}`)) errors.push(`dependents: ${d.unit} (of ${d.of}) was found by "impact analyze" and may not be dropped (lower its risk with a reason instead)`);
  if (!report.analysis) errors.push('analysis: keep the "analysis" block "impact analyze" wrote');
  return errors;
}
