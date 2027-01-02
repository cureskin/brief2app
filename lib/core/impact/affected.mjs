// `brief2app affected` (ADR-028): what a change can break in one repo, computed by a script with no LLM, so QA and
// developers run only that locally and leave the full suites and coverage to CI. The chain: changed files (git diff
// base...head, plus uncommitted and untracked files when no head is given) -> shared-code check (a match means the
// whole suite) -> `nx show projects --affected` where Nx exists -> related tests from the repo's runner
// (`jest --listTests --findRelatedTests`, `vitest list --filesOnly --related`), else #96's static import scan ->
// the commands to run, as argument arrays. Tools are the repo's own (lib/infra/tools.mjs: node_modules/.bin, never a
// global install, never fetched), run in the foreground with a timeout and TOOL_ENV (NX_DAEMON=false): nothing is
// left running. A missing tool is `unavailable` with a reason, never installed.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { listFiles, readText, parseJsonc, nxFacts } from '../project/repo-facts.mjs';
import { resolveTool, runTool, parseJsonOutput, TOOL_ENV } from '../../infra/tools.mjs';
import { jestRelated, nxAffected, staticRelatedTests } from './impact-analyze.mjs';
import { matchPath } from '../../util/glob.mjs';

const CODE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/**
 * Shared code by default (repo root only; `*` never crosses a folder): files every test depends on, so a change to
 * one runs the whole suite. The repo map's `sharedCode` replaces this list when the repo-reader recorded one; Nx's
 * `namedInputs.sharedGlobals` entries are added to it.
 */
export const DEFAULT_SHARED = Object.freeze([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  '.nvmrc', '.node-version', 'nx.json', 'tsconfig.json', 'tsconfig.*.json',
  'jest.config.*', 'jest.preset.*', 'jest.setup.*', 'vitest.config.*', 'vitest.workspace.*', 'vitest.setup.*', 'vite.config.*',
  'babel.config.*', '.babelrc', '.babelrc.*', '.swcrc',
]);

/** Env of every tool run and of every nx command `affected` returns: no Nx daemon, cloud or TUI. */
const NX_ENV = Object.freeze({ NX_DAEMON: TOOL_ENV.NX_DAEMON, NX_NO_CLOUD: TOOL_ENV.NX_NO_CLOUD, NX_TUI: TOOL_ENV.NX_TUI, CI: TOOL_ENV.CI });
const NX_TARGETS = ['lint', 'typecheck', 'test'];

function gitRunner(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

const hasRef = (dir, ref, git) => { try { git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); return true; } catch { return false; } };
const zList = (s) => String(s).split('\0').filter(Boolean);

/** The base ref: --base, else origin/<default branch> (repo map, then nx.json defaultBase, then main), else the local branch. */
export function defaultBase(dir, { repoMap, nx, git = gitRunner } = {}) {
  const branch = repoMap?.defaultBranch || nx?.defaultBase || 'main';
  return hasRef(dir, `origin/${branch}`, git) ? `origin/${branch}` : branch;
}

/**
 * Changed files between `base` and `head` (three-dot: what the branch changed). Without `head`, the working tree
 * counts too: uncommitted and untracked files, so a developer checks before committing.
 */
export function changedFiles(dir, base, head, { git = gitRunner } = {}) {
  for (const ref of [base, head].filter(Boolean)) if (!hasRef(dir, ref, git)) throw new Error(`${path.basename(dir)}: ref ${ref} not found (fetch it first)`);
  const files = zList(git(dir, ['diff', '--name-only', '--no-renames', '-z', `${base}...${head ?? 'HEAD'}`]));
  if (!head) files.push(...zList(git(dir, ['diff', '--name-only', '--no-renames', '-z', 'HEAD'])), ...zList(git(dir, ['ls-files', '--others', '--exclude-standard', '-z'])));
  return [...new Set(files)].sort();
}

/** Shared-code globs: { source, globs }. The repo map's list when present, else the defaults plus Nx sharedGlobals. */
export function sharedGlobs(dir, { repoMap } = {}) {
  if (Array.isArray(repoMap?.sharedCode) && repoMap.sharedCode.length) return { source: 'repo map', globs: [...repoMap.sharedCode] };
  let nxJson = null;
  try { nxJson = parseJsonc(readText(dir, 'nx.json') ?? 'null'); } catch { /* unreadable nx.json: defaults only */ }
  const extra = (nxJson?.namedInputs?.sharedGlobals ?? [])
    .filter((x) => typeof x === 'string' && x.startsWith('{workspaceRoot}/'))
    .map((x) => x.slice('{workspaceRoot}/'.length));
  return { source: extra.length ? 'defaults + nx.json sharedGlobals' : 'defaults', globs: [...new Set([...DEFAULT_SHARED, ...extra])] };
}

/** Which test runner the repo uses: jest, vitest or none, from its configs and dependencies. Both: the root config wins, then jest. */
export function detectRunner(dir, files) {
  const pkgs = files.filter((f) => /(^|\/)package\.json$/.test(f)).map((f) => { try { return JSON.parse(readText(dir, f) ?? '{}'); } catch { return {}; } });
  const dep = (name) => pkgs.some((p) => name in (p.dependencies ?? {}) || name in (p.devDependencies ?? {}));
  const jestCfg = files.filter((f) => /(^|\/)jest\.config\.[cm]?[jt]s(on)?$/.test(f));
  const vitestCfg = files.filter((f) => /(^|\/)vitest\.(config|workspace)\.[cm]?[jt]s$/.test(f) || (/(^|\/)vite\.config\.[cm]?[jt]s$/.test(f) && /\btest\s*:/.test(readText(dir, f) ?? '')));
  const jest = jestCfg.length > 0 || pkgs.some((p) => p.jest) || dep('jest');
  const vitest = vitestCfg.length > 0 || dep('vitest');
  if (jest && vitest) return vitestCfg.some((f) => !f.includes('/')) && !jestCfg.some((f) => !f.includes('/')) ? 'vitest' : 'jest';
  return jest ? 'jest' : vitest ? 'vitest' : 'none';
}

/** `vitest list --filesOnly --json --related <file>...`: lists the related test files without running them. */
export function vitestRelated(dir, code, { run, env } = {}) {
  const vitest = resolveTool('vitest', { repoDir: dir, allowPath: false });
  const parse = (s) => parseJsonOutput(s).map((x) => (typeof x === 'string' ? x : x.file)).filter(Boolean)
    .map((p) => (path.isAbsolute(p) ? path.relative(dir, p) : p).split(path.sep).join('/')).sort();
  return runTool(vitest, ['list', '--filesOnly', '--json', ...code.map((f) => `--related=${path.join(dir, f)}`)], { cwd: dir, run, env, parse });
}

/** Nx targets the workspace has among lint, typecheck and test (inferred plugins: lint and test). */
function nxTargets(nx) {
  const have = new Set([...(nx?.targetDefaults ?? []), ...(nx?.projects ?? []).flatMap((p) => Object.keys(p.targets ?? {}))]);
  const found = NX_TARGETS.filter((t) => have.has(t));
  return found.length ? found : nx?.plugins?.length ? ['lint', 'test'] : [];
}

/** The repo's test runner script for a whole-suite run when no runner is known (`npm test` and the like), or null. */
function packageTest(dir, files) {
  let pkg;
  try { pkg = JSON.parse(readText(dir, 'package.json') ?? 'null'); } catch { return null; }
  if (!pkg?.scripts?.test) return null;
  const pm = files.includes('pnpm-lock.yaml') ? 'pnpm' : files.includes('yarn.lock') ? 'yarn' : files.some((f) => /^bun\.lockb?$/.test(f)) ? 'bun' : 'npm';
  return { cmd: pm, args: pm === 'bun' ? ['run', 'test'] : ['test'] };
}

/**
 * Pick the CI evidence of one PR from the watcher's snapshot (pr-watch-state.json, PR-02): the head sha and each
 * check run's name, workflow, status and conclusion. QA cites these for full suites and coverage. Null when the
 * PR has no snapshot yet.
 */
export function ciEvidence(watchState, prKey) {
  const snap = watchState?.prs?.[prKey]?.snapshot;
  if (!snap) return null;
  return {
    pr: prKey, headSha: snap.head ?? null, complete: snap.complete !== false,
    checks: (snap.checks ?? []).map((c) => ({ name: c.name, workflow: c.workflow ?? null, status: c.status ?? null, conclusion: c.conclusion ?? null, runId: c.runId ?? null, headSha: snap.head ?? null })),
  };
}

/**
 * The affected set of one repo. `repo`: the checkout; `base`/`head`: refs (head omitted: the working tree);
 * `repoMap`: #96's repo map when the run has a profile; `run`: tool runner (tests inject one); `git`: git runner.
 * Returns { repo, base, head, changed[], nx: { status, projects[] }, tests: { runner, status, files[] }, all,
 * reason, shared: { source, globs, matched[] }, commands: [{ cmd, args, cwd, env?, why }], notes[] }.
 */
export function affected({ repo, base, head, repoMap = null, run, git = gitRunner }) {
  const dir = path.resolve(repo);
  if (!fs.existsSync(dir)) throw new Error(`repo ${repo} not found`);
  const files = listFiles(dir, { git });
  const nx = nxFacts(dir, files);
  const b = base || defaultBase(dir, { repoMap, nx, git });
  const changed = changedFiles(dir, b, head, { git });
  const present = changed.filter((f) => fs.existsSync(path.join(dir, f)));
  const code = present.filter((f) => CODE_RE.test(f));
  const shared = sharedGlobs(dir, { repoMap });
  const matched = changed.filter((f) => shared.globs.some((g) => matchPath(g, f)));
  const all = matched.length > 0;
  const runner = detectRunner(dir, files);
  const notes = [];
  const commands = [];
  const tool = (name) => resolveTool(name, { repoDir: dir, allowPath: false });
  const cmdOf = (t, args, why, env) => ({ cmd: t.cmd, args: [...t.args, ...args], cwd: dir, ...(env ? { env } : {}), why });
  const headArgs = head ? [`--head=${head}`] : [];

  // Nx: affected projects (skipped when the whole suite runs anyway).
  let nxOut;
  const targets = nxTargets(nx);
  if (!nx) nxOut = { status: 'none', reason: 'not an Nx workspace (no nx.json)', projects: [] };
  else if (!changed.length) nxOut = { status: 'skipped', reason: 'nothing changed', projects: [] };
  else if (all) nxOut = { status: 'skipped', reason: 'shared code changed: every project runs', projects: [] };
  else {
    const r = nxAffected(dir, b, head, { run, env: TOOL_ENV });
    nxOut = r.status === 'ran'
      ? { status: 'ran', via: r.via, projects: (Array.isArray(r.data) ? r.data : []).map(String).sort() }
      : { status: r.status, reason: r.reason, projects: [] };
  }
  const nxTool = nx ? tool('nx') : null;
  // Nx runs a target when its command is in the list: every project (shared code) or the affected ones.
  const nxRuns = (target) => Boolean(nxTool && !nxTool.unavailable && targets.includes(target) && (all || (nxOut.status === 'ran' && nxOut.projects.length > 0)));
  const nxRunsTests = nxRuns('test');
  if (nxTool && !nxTool.unavailable && targets.length) {
    if (all) commands.push(cmdOf(nxTool, ['run-many', '-t', targets.join(','), '--outputStyle=static'], `shared code changed (${matched.slice(0, 3).join(', ')}): every project's ${targets.join(', ')}`, NX_ENV));
    else if (nxOut.status === 'ran' && nxOut.projects.length) commands.push(cmdOf(nxTool, ['affected', '-t', targets.join(','), `--base=${b}`, ...headArgs, '--outputStyle=static'], `${targets.join(', ')} of the ${nxOut.projects.length} affected Nx project(s)`, NX_ENV));
  }

  // Related tests from the runner, else the static import scan (#96).
  let tests;
  if (!changed.length) tests = { runner, status: 'skipped', reason: 'nothing changed', files: [] };
  else if (all) tests = { runner, status: 'skipped', reason: 'shared code changed: the whole suite runs', files: [] };
  else if (!code.length) tests = { runner, status: 'skipped', reason: 'no code file changed', files: [] };
  else if (runner === 'none') tests = { runner, status: 'static', reason: 'no jest or vitest in the repo: static import scan', files: staticRelatedTests(dir, files, code) };
  else {
    const r = runner === 'jest' ? jestRelated(dir, code, { run, env: TOOL_ENV }) : vitestRelated(dir, code, { run, env: TOOL_ENV });
    tests = r.status === 'ran'
      ? { runner, status: 'ran', via: r.via, files: r.data }
      : { runner, status: r.status, reason: `${r.reason}; used the static import scan`, files: staticRelatedTests(dir, files, code) };
  }
  if (!nxRunsTests && changed.length) {
    const rt = runner === 'none' ? null : tool(runner);
    if (rt && !rt.unavailable) {
      const ci = runner === 'jest' ? ['--ci'] : [];
      if (all) commands.push(cmdOf(rt, runner === 'jest' ? ci : ['run'], `shared code changed (${matched.slice(0, 3).join(', ')}): the whole ${runner} suite`));
      else if (code.length) commands.push(cmdOf(rt, runner === 'jest' ? [...ci, '--passWithNoTests', '--findRelatedTests', ...code] : ['related', '--run', ...code], `${runner} tests related to the ${code.length} changed code file(s)`));
    } else if (rt) notes.push(`${rt.unavailable}: install the repo's dependencies (npm ci) to run its tests; brief2app installs nothing`);
    else if (all) {
      const pt = packageTest(dir, files);
      if (pt) commands.push({ ...pt, cwd: dir, why: 'shared code changed and no jest or vitest: the repo\'s test script' });
    } else if (tests.files.length) notes.push(`no jest or vitest: run the ${tests.files.length} statically related test file(s) with the repo's own test command`);
  }

  // Lint on the changed code files where Nx does not run lint.
  const eslint = tool('eslint');
  if (code.length && !eslint.unavailable && !nxRuns('lint')) {
    commands.push(cmdOf(eslint, code, `lint on the ${code.length} changed code file(s)`));
  }

  const reason = !changed.length ? `nothing changed between ${b} and ${head ?? 'the working tree'}`
    : all ? `shared code changed (${matched.slice(0, 5).join(', ')}; globs from ${shared.source}): run the whole suite`
      : [nxOut.status === 'ran' ? `${nxOut.projects.length} affected Nx project(s)` : null, `${tests.files.length} related test file(s) (${tests.status === 'ran' ? `${runner} selection` : tests.status === 'skipped' ? tests.reason : 'static import scan'})`].filter(Boolean).join('; ');
  return {
    repo: dir, base: b, head: head ?? null, changed,
    nx: nxOut, tests, all, reason,
    shared: { source: shared.source, globs: shared.globs, matched },
    commands, notes,
  };
}
