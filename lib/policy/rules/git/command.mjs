import fs from 'node:fs';
import path from 'node:path';
import { segments, stripPrefix, SHELL_WRAPPERS, LITERAL, LOOP_WORDS, BRACE } from '../../shell/parse.mjs';
import { PROTECTED_BRANCHES, pushDestinations, pushReposAcross, resolveProjectRepos } from './push.mjs';
import { checkGitConfigOption } from './config.mjs';
import { checkGitLocal, gitExecCommands } from './local-denylist.mjs';
import { defaultExec } from '../../../infra/proc.mjs';
import { worktreeAddPath } from './worktree.mjs';
import { checkGhSegment } from '../gh/segment.mjs';
import { gitBraceReason } from './brace.mjs';
import { githubRepo } from './paths.mjs';
import { parseGit } from './parse.mjs';
import { createForkCache } from '../../fork-cache.mjs';

/**
 * Decide on one Bash command. ctx: {cwd, projectRoot (where `git -c` is refused), projectRepo, projectRepos?:Set<lowercase owner/repo>,
 * improveRepos:Set<lowercase owner/repo>, improveTarget?:lowercase owner/repo, exec}. projectRepos (multi-repo
 * workspaces) wins over projectRepo. improveTarget (selfImprove on) also allows improve/* pushes to a GitHub fork of it.
 * Returns null if allowed, else a reason string.
 */
export function checkCommand(command, ctx) {
  const exec = ctx.exec || defaultExec;
  const projectSet = () => ctx.projectRepos ?? new Set(ctx.projectRepo ? [ctx.projectRepo.toLowerCase()] : []);
  /** The repos where brief2app may open pull requests: the run's repos, the improvement target and the user's fork of it. */
  const prRepos = () => new Set([...projectSet(), ...ctx.improveRepos, ctx.improveTarget].filter(Boolean).map((r) => r.toLowerCase()));
  const forkParents = ctx.forkParents ?? createForkCache();
  const forkParentOf = (repo) => { // GitHub parent of a fork, lowercase; '' when not a fork or unknown
    const known = forkParents.get(repo);
    if (known !== undefined) return known;
    let parent;
    try { parent = String(exec('gh', ['api', `repos/${repo}`, '--jq', '.parent.full_name // ""'])).trim().toLowerCase(); } catch { return ''; /* unknown: not allowed, and not remembered */ }
    forkParents.set(repo, parent);
    return parent;
  };
  const improveAllowed = (repo) => ctx.improveRepos.has(repo)
    || (!!ctx.improveTarget && (repo === ctx.improveTarget || forkParentOf(repo) === ctx.improveTarget));
  const projectLabel = () => [...projectSet()].join(', ') || 'unknown';
  const existsSync = ctx.existsSync || fs.existsSync;
  // `git -C <repo> worktree add <path>` earlier in this command: a push from <path> uses <repo>'s remotes. Only for
  // paths that do not exist yet; an existing directory keeps its own remotes (the add would fail and a `;` chain go on).
  const pendingWorktrees = new Map();
  // `cd <dir>` earlier in this command changes where a later git runs. Segments lose `&&`/`||`/subshell scoping,
  // so a later git may run in ctx.cwd or in any cd target: check every candidate. An unreadable cd target taints them.
  const cdTargets = [];
  let cdUnknown = false;
  const segs = segments(command);
  // A loop runs its commands many times with changing variables, so a gh write in it cannot be checked once.
  const inLoop = segs.some((s) => LOOP_WORDS.has(s[0]));
  // GH_REPO / GH_HOST choose the repo or host of a gh command that has no --repo.
  const ghEnvWord = segs.flat().find((a) => /^GH_(REPO|HOST)=/.test(a));
  const env = ctx.env || {};
  const ghEnv = ghEnvWord ? `the command sets ${ghEnvWord.split('=')[0]}`
    : env.GH_REPO ? 'GH_REPO is set in the environment'
      : env.GH_HOST && env.GH_HOST !== 'github.com' ? 'GH_HOST is set in the environment' : null;
  /** Lowercase owner/repo of every remote where a cwd-relative gh command may run; null when unknown. */
  const cwdRepos = () => {
    if (cdUnknown) return null;
    const repos = new Set();
    for (const dir of new Set([ctx.cwd, ...cdTargets])) {
      let out;
      try { out = String(exec('git', ['-C', dir, 'remote', '-v'])); } catch { return null; }
      const urls = out.split('\n').map((l) => l.trim().split(/\s+/)[1]).filter(Boolean);
      if (!urls.length) return null;
      for (const u of urls) {
        const r = githubRepo(u);
        if (!r) return null;
        repos.add(r);
      }
    }
    return [...repos];
  };
  for (const raw of segs) {
    // GIT_CONFIG_*, GIT_DIR, ... in the environment can redirect a push after we inspect it
    // (export/env/prefix forms alike; fail closed on any GIT_*= word)
    if (raw.some((a) => /^GIT_\w*=/.test(a))) {
      return 'setting GIT_* environment variables is not allowed during a brief2app run';
    }
    const seg = stripPrefix(raw);
    if (!seg.length) continue;
    if (/[$`]/.test(seg[0]) || seg[0].includes(BRACE)) return `command name "${seg[0].replace(BRACE, '')}" comes from a substitution or brace expansion and cannot be checked`;
    const cmd = path.basename(seg[0]);
    if (cmd === 'git') {
      const reason = gitBraceReason(seg);
      if (reason) return reason;
    }
    if (SHELL_WRAPPERS.has(cmd)) {
      // Normalization only adds refusals: strip quotes/escapes so g\it or "gi"t still reads as git.
      const args = seg.slice(1);
      if (args.some((a) => /(^|[\s;&|(`])(git|gh)(\s|$)/.test(a.replace(/[\\'"]/g, '')))) {
        return `running git/gh through "${cmd}" is not allowed during a brief2app run`;
      }
      // sh -c '<cmd>' / eval <cmd>: the inner command gets the same checks.
      const ci = args.findIndex((a) => /^-\w*c\w*$/.test(a));
      const inner = cmd === 'eval' ? args.join(' ') : ci >= 0 ? args[ci + 1] : null;
      if (inner && (ctx.depth || 0) < 3) {
        const r = checkCommand(inner, { ...ctx, depth: (ctx.depth || 0) + 1 });
        if (r) return r;
      }
    }
    if (cmd === 'cd' || cmd === 'pushd') {
      const target = seg[1];
      if (seg.length !== 2 || !target || /[$`~]/.test(target) || target.includes(BRACE) || target === '-' || target.startsWith(LITERAL)) cdUnknown = true;
      else for (const base of [ctx.cwd, ...cdTargets]) cdTargets.push(path.resolve(base, target));
    }
    if (cmd === 'hub') return 'hub is not allowed during a brief2app run; use gh';
    if (['find', 'parallel', 'watch'].includes(cmd) && seg.slice(1).some((a) => /^(git|gh)$/.test(path.basename(a.replace(/[\\'"]/g, ''))))) {
      return `running git/gh through "${cmd}" is not allowed during a brief2app run; run it as its own command`;
    }
    if (cmd === 'curl' && seg.some((a) => /api\.github\.com/.test(a))) return 'direct GitHub API calls with curl are not allowed; use the allowed gh commands';

    if (cmd === 'git') {
      const g = parseGit(seg);
      if (g.unsafe) return g.unsafe;
      if (g.configs.length) {
        // `env -C <dir> git` / `sudo -D <dir> git`: the launcher changes the directory git runs in
        const gitAt = raw.findIndex((a) => path.basename(a) === 'git');
        const chdirLauncher = raw.slice(0, gitAt < 0 ? raw.length : gitAt).some((a) => /^(-C|-D|--chdir)(=|$)/.test(a));
        const reason = checkGitConfigOption(g, { bases: [ctx.cwd, ...cdTargets], cdUnknown, chdirLauncher, projectRoot: ctx.projectRoot, exec, existsSync });
        if (reason) return reason;
      }
      if (!g.sub) return 'bare git invocation is not allowed';
      if (g.sub === 'worktree') {
        const wt = worktreeAddPath(g.args);
        const repoDir = g.cwdOverride ? path.resolve(ctx.cwd, g.cwdOverride) : ctx.cwd;
        if (wt) {
          const wtPath = path.resolve(repoDir, wt);
          if (!existsSync(wtPath)) pendingWorktrees.set(wtPath, repoDir);
        }
      }
      if (g.sub === 'push') {
        const p = pushDestinations(g.args, () => {
          const dirs = [...new Set([ctx.cwd, ...cdTargets].map((b) => (g.cwdOverride ? path.resolve(b, g.cwdOverride) : b)))];
          const branches = new Set();
          for (const dir of dirs) {
            try {
              const ref = String(exec('git', ['-C', dir, 'symbolic-ref', '-q', 'HEAD'])).trim();
              if (!ref.startsWith('refs/heads/')) return null; // detached or unreadable: fail closed
              branches.add(ref.slice('refs/heads/'.length));
            } catch {
              return null;
            }
          }
          return [...branches];
        });
        if (p.error) return p.error;
        if (g.globals.some((a) => /^--(git-dir|work-tree|namespace)/.test(a))) return 'git push with --git-dir/--work-tree/--namespace is not allowed';
        if (cdUnknown && !(g.cwdOverride && path.isAbsolute(g.cwdOverride))) {
          return 'git push after a cd whose target cannot be checked is not allowed; push with git -C <absolute worktree path> push origin <branch>';
        }
        const r = pushReposAcross(p.remote, g.cwdOverride, [ctx.cwd, ...cdTargets], pendingWorktrees, exec, existsSync);
        const { repos } = r;
        const missingDir = r.missingDir
          ? ` (${r.missingDir} does not exist when the command is checked; create it in an earlier command, then push)` : '';
        for (const d of p.dests) {
          if (PROTECTED_BRANCHES.has(d)) return `git push to protected branch "${d}" is not allowed`;
          if (d.startsWith('b2a/')) {
            const project = projectSet();
            if (!project.size || !repos || repos.some((r) => !project.has(r))) return `b2a/* branches may only be pushed to the generated project's remote (${projectLabel()}), not ${repos?.join(', ') || `unidentified remote "${p.remote}"`}${missingDir}`;
            continue;
          }
          if (d.startsWith('improve/')) {
            if (!repos || repos.some((r) => !improveAllowed(r))) return `improve/* branches may only be pushed to the improvement target or your fork (${[...ctx.improveRepos].join(', ') || 'none resolved'})${missingDir}`;
            continue;
          }
          return `git push to "${d}" is not allowed; only b2a/* and improve/* branches may be pushed`;
        }
        continue;
      }
      // Every other subcommand is local (human decision 2026-12-06): allowed unless denylisted.
      const reason = checkGitLocal(g, g.cwdOverride ? path.resolve(ctx.cwd, g.cwdOverride) : ctx.cwd, exec);
      if (reason) return reason;
      // rebase --exec, submodule foreach, bisect run, ...: the command they run gets the same checks as sh -c
      for (const inner of gitExecCommands(g.sub, g.args)) {
        if (/(^|[\s;&|(`/])(git|gh)([\s-]|$)/.test(inner.replace(/[\\'"]/g, ''))) {
          return `running git/gh through "git ${g.sub}" is not allowed during a brief2app run; run it as its own command`;
        }
        if ((ctx.depth || 0) < 3) {
          const r = checkCommand(inner, { ...ctx, depth: (ctx.depth || 0) + 1 });
          if (r) return r;
        }
      }
      continue;
    }

    if (cmd === 'gh') {
      const reason = checkGhSegment(seg, { projectSet, prRepos, improveAllowed, ctx, exec, cwdRepos, ghEnv, inLoop });
      if (reason) return reason;
      continue;
    }
  }
  return null;
}

/** The git/gh guard (ADR-012, ADR-039): one Bash command is checked segment by segment against the git denylist and the gh allowlist. */
export const gitCommand = {
  id: 'git.command',
  events: ['tool.before'],
  check(event, facts) {
    if (event.tool !== 'Bash' || !facts.run?.dir) return null;
    // no text prefilter: quoting (g\it, gi""t) and substitutions hide the command name from a regex
    const command = String(event.toolInput?.command || '');
    let projectRepos;
    return checkCommand(command, {
      cwd: path.resolve(event.cwd || event.projectRoot),
      projectRoot: path.resolve(event.projectRoot),
      improveRepos: facts.improveRepos,
      forkParents: facts.forkParents,
      // Before the G5 flow writes improve.json, selfImprove.mode on still lets improve/* go to the target or a fork of it.
      get improveTarget() { return facts.improveTarget; },
      exec: facts.exec,
      env: facts.env,
      get projectRepos() { // resolved only when a push or gh pr needs it: the root's origin, or each child repo's in a multi-repo workspace
        if (projectRepos === undefined) projectRepos = resolveProjectRepos(event.projectRoot, facts.exec);
        return projectRepos;
      },
    });
  },
};
