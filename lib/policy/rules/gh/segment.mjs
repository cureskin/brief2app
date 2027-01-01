import { flagValue } from '../git/worktree.mjs';
import { parseRepo } from '../../../core/improve/improve-target.mjs';
import { PR_LABEL, ensurePrLabel } from '../../../core/delivery/pr-label.mjs';
import { GH_API_FIELD, GH_PLACEHOLDER, ghApiMethod, ghApiWrites } from './api.mjs';
import { GH_READS } from './allowlist.mjs';
import { SHELL_EXPANSION } from '../git/brace.mjs';
import { checkBranchCreate } from './branch-create.mjs';
import { checkCommentPost, isImprovePr } from './comment.mjs';
import { checkExtension, checkPrArtifact } from './pr-artifact.mjs';
import { checkLabelList, checkLabelWrite, checkPrCreateLabel } from './labels.mjs';

/**
 * The gh allowlist: one row per permitted gh command shape (ADR-012, ADR-039), each with the check of its flags and
 * repos. A shape with no row is denied. `q` carries the facts a row may need: the run's repos, the improvement
 * repos, the command's loop and env context, and the exec port.
 */
export const GH_RULES = [
  {
    id: 'gh.auth.status',
    match: (group, action) => group === 'auth' && action === 'status',
    check: () => {
      return null;
    },
  },
  {
    id: 'gh.auth.token',
    match: (group, action) => group === 'auth' && action === 'token',
    check: () => {
      return 'gh auth token would print the credential; not allowed';
    },
  },
  {
    id: 'gh.repo.fork',
    match: (group, action) => group === 'repo' && action === 'fork',
    check: (seg) => {
      if (seg.includes('--clone') && !seg.includes('--clone=false')) return 'gh repo fork must use --clone=false';
      return null;
    },
  },
  {
    id: 'gh.repo.view',
    match: (group, action) => group === 'repo' && action === 'view',
    check: () => {
      return null;
    },
  },
  {
    id: 'gh.repo.sync-clone',
    match: (group, action) => group === 'repo' && (action === 'sync' || action === 'clone'),
    check: (seg, { action, improveAllowed }) => {
      // Only the improvement target or the user's fork of it (resolved like improve/* pushes): a stale fork blocked
      // a plugin-improvement PR mid-run. Explicit repo, no other options except `sync --branch`, never --force.
      const rest = seg.slice(seg.indexOf(action) + 1);
      if (seg.slice(1, seg.indexOf(action)).some((a) => a.startsWith('-'))) return `gh repo ${action}: put options after the subcommand`;
      const positional = [];
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (action === 'sync' && (a === '--branch' || a === '-b')) { if (!rest[i + 1] || rest[i + 1].startsWith('-')) return 'gh repo sync --branch takes a branch name'; i++; continue; }
        if (action === 'sync' && /^--branch=[^-]/.test(a)) continue;
        if (a.startsWith('-')) return `gh repo ${action} option ${a} is not allowed`;
        positional.push(a);
      }
      const max = action === 'clone' ? 2 : 1;
      if (!positional.length || positional.length > max) return `gh repo ${action} takes the repository explicitly${action === 'clone' ? ' and an optional directory' : ''}`;
      const repo = parseRepo(positional[0])?.toLowerCase();
      if (!repo || !improveAllowed(repo)) return `gh repo ${action} is allowed only for the improvement target or your fork of it, not ${positional[0]}`;
      return null;
    },
  },
  {
    id: 'gh.pr.merge',
    match: (group, action) => group === 'pr' && action === 'merge',
    check: (seg, { repoFlag, projectSet }) => {
      // The orchestrator merges a PR once it is human-approved and green (skills/build reference). The guard checks only
      // the command shape: one PR on a workspace repo, explicit --repo, a merge method, --match-head-commit, and (workspace
      // owner's decision 2026-12-08) --admin, --auto, --disable-auto and --delete-branch; any other flag is denied.
      if (!repoFlag) return 'gh pr merge needs an explicit --repo <owner/name> during a brief2app run';
      if (!projectSet().has(parseRepo(repoFlag)?.toLowerCase())) return `gh pr merge against ${repoFlag} is not allowed`;
      if (seg.slice(1, seg.indexOf('merge')).some((a) => a.startsWith('-'))) return 'gh pr merge: put options after the PR, not before the subcommand';
      const rest = seg.slice(seg.indexOf('merge') + 1);
      const positional = [];
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        const flag = a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
        if (flag === '--repo' || flag === '-R' || flag === '--match-head-commit') { if (flag === a) i++; continue; }
        if (/^(--merge|-m|--squash|-s|--rebase|-r|--admin|--auto|--disable-auto|--delete-branch|-d)$/.test(a)) continue;
        if (a.startsWith('-')) return `gh pr merge option ${a} is not allowed`;
        positional.push(a);
      }
      if (positional.length !== 1) return 'gh pr merge takes exactly one PR number, URL or branch';
      return null;
    },
  },
  {
    id: 'gh.pr.create-view-list-checks',
    match: (group, action) => group === 'pr' && (action === 'create' || action === 'view' || action === 'list' || action === 'checks'),
    check: (seg, { action, repoFlag, prRepos, exec }) => {
      const allowedRepos = prRepos();
      if (repoFlag && !allowedRepos.has(parseRepo(repoFlag)?.toLowerCase())) return `gh pr ${action} against ${repoFlag} is not allowed`;
      if (action === 'create') {
        const missing = checkPrCreateLabel(seg, repoFlag);
        if (missing) return missing;
        // The label is created here when the repo lacks it, so the PR never fails on a missing label (human decision 2027-01-01).
        ensurePrLabel(parseRepo(repoFlag ?? ''), exec);
      }
      return null;
    },
  },
  {
    id: 'gh.run.view-list',
    match: (group, action) => group === 'run' && (action === 'view' || action === 'list'),
    check: (seg, { action, repoFlag, projectSet }) => {
      // Read-only CI inspection (status, failed-step logs) on the workspace repos, so agents can diagnose a red check.
      if (!repoFlag) return `gh run ${action} needs an explicit --repo <owner/name> during a brief2app run`;
      if (!projectSet().has(parseRepo(repoFlag)?.toLowerCase())) return `gh run ${action} against ${repoFlag} is not allowed`;
      return null;
    },
  },
  {
    id: 'gh.run.rerun',
    match: (group, action) => group === 'run' && action === 'rerun',
    check: (seg, { repoFlag, projectSet }) => {
      // Re-running a workflow run on a workspace repo only repeats what CI already ran for that commit (e.g. rebuild
      // an image after a secret changed). Named run id or --job, explicit --repo, allowlisted flags only.
      if (!repoFlag) return 'gh run rerun needs an explicit --repo <owner/name> during a brief2app run';
      if (!projectSet().has(parseRepo(repoFlag)?.toLowerCase())) return `gh run rerun against ${repoFlag} is not allowed`;
      const rest = seg.slice(seg.indexOf('rerun') + 1);
      const positional = [];
      let job = false;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--repo' || a === '-R') { i++; continue; }
        if (/^(--repo|-R)=/.test(a)) continue;
        if (a === '--job' || a === '-j') { if (!/^\d+$/.test(rest[i + 1] || '')) return 'gh run rerun --job takes a numeric job id'; job = true; i++; continue; }
        if (/^--job=\d+$/.test(a)) { job = true; continue; }
        if (a === '--failed') continue;
        if (a.startsWith('-')) return `gh run rerun option ${a} is not allowed`;
        positional.push(a);
      }
      if (positional.some((a) => !/^\d+$/.test(a))) return 'gh run rerun takes a numeric run id';
      if (job ? positional.length > 1 : positional.length !== 1) return 'gh run rerun takes exactly one run id (or --job <id>)';
      return null;
    },
  },
  {
    id: 'gh.pr.comment-edit',
    match: (group, action) => group === 'pr' && (action === 'comment' || action === 'edit'),
    check: (seg, { action, repoFlag, projectSet, ctx, exec }) => {
      // A conversation comment (same as the allowed gh api issues/<n>/comments POST) or a corrected title/body on a
      // workspace repo PR, e.g. to fix a cross-reference or note a commit added to an open PR. Explicit --repo, one PR,
      // allowlisted flags only: no labels (but `edit --add-label brief2app`), reviewers, base-branch or milestone changes, no --edit-last/--web.
      if (!repoFlag) return `gh pr ${action} needs an explicit --repo <owner/name> during a brief2app run`;
      const prRepo = parseRepo(repoFlag)?.toLowerCase();
      const onImproveRepo = !projectSet().has(prRepo) && [...ctx.improveRepos, ctx.improveTarget].filter(Boolean).map((r) => r.toLowerCase()).includes(prRepo);
      if (!projectSet().has(prRepo) && !onImproveRepo) return `gh pr ${action} against ${repoFlag} is not allowed`;
      if (seg.slice(1, seg.indexOf(action)).some((a) => a.startsWith('-'))) return `gh pr ${action}: put options after the PR, not before the subcommand`;
      const valueFlags = action === 'comment' ? ['--body', '-b', '--body-file', '-F'] : ['--body', '-b', '--body-file', '-F', '--title', '-t'];
      const addLabel = action === 'edit' ? '--add-label' : null;
      const rest = seg.slice(seg.indexOf(action) + 1);
      const positional = [];
      let content = false;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        const flag = a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
        if (flag === '--repo' || flag === '-R') { if (flag === a) i++; continue; }
        if (valueFlags.includes(flag)) { content = true; if (flag === a) i++; continue; }
        if (flag === addLabel) {
          // the brief2app label only (human decision 2026-12-31, ADR-039): the backfill of a PR opened without it
          const v = flag === a ? rest[++i] : a.slice(flag.length + 1);
          if (v !== PR_LABEL) return `gh pr edit --add-label is allowed only for ${PR_LABEL}, not ${v ?? 'nothing'}`;
          content = true;
          continue;
        }
        if (a.startsWith('-')) return `gh pr ${action} option ${a} is not allowed`;
        positional.push(a);
      }
      if (positional.length !== 1) return `gh pr ${action} takes exactly one PR number, URL or branch`;
      if (!content) return `gh pr ${action} needs ${action === 'comment' ? '--body or --body-file' : `--body, --body-file, --title or --add-label ${PR_LABEL}`} (no editor during a run)`;
      if (onImproveRepo) {
        // On the improvement target or fork, only the run's own improvement PRs (head branch improve/*), never other PRs there.
        let head = '';
        try { head = String(exec('gh', ['pr', 'view', positional[0], '--repo', prRepo, '--json', 'headRefName', '--jq', '.headRefName'])).trim(); } catch { /* unknown: not allowed */ }
        if (!head.startsWith('improve/')) return `gh pr ${action} on ${repoFlag} is allowed only for improve/* PRs`;
      }
      return null;
    },
  },
  {
    id: 'gh.pr.close',
    match: (group, action) => group === 'pr' && action === 'close',
    check: (seg, { repoFlag, projectSet }) => {
      // Closing is reversible (gh pr reopen) and only on the generated project's own repos, named explicitly.
      // Allowlisted flags only: --delete-branch would delete a remote branch, which pushes may not do either.
      if (!repoFlag) return 'gh pr close needs an explicit --repo <owner/name> during a brief2app run';
      if (!projectSet().has(parseRepo(repoFlag)?.toLowerCase())) return `gh pr close against ${repoFlag} is not allowed`;
      const rest = seg.slice(seg.indexOf('close') + 1);
      if (seg.slice(1, seg.indexOf('close')).some((a) => a.startsWith('-'))) return 'gh pr close: put options after the PR, not before the subcommand';
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === '--repo' || a === '-R' || a === '--comment' || a === '-c') { i++; continue; }
        if (/^(--repo|-R|--comment|-c)=/.test(a)) continue;
        if (a.startsWith('-')) return `gh pr close option ${a} is not allowed`;
      }
      if (rest.filter((a, i) => !a.startsWith('-') && !/^(--repo|-R|--comment|-c)$/.test(rest[i - 1] || '')).length !== 1) return 'gh pr close takes exactly one PR number, URL or branch';
      return null;
    },
  },
  {
    id: 'gh.extension',
    match: (group) => group === 'extension',
    check: (seg) => {
      const reason = checkExtension(seg);
      if (reason) return reason;
      return null;
    },
  },
  {
    id: 'gh.pr-artifact',
    match: (group) => group === 'pr-artifact',
    check: (seg, { action, prRepos }) => {
      const reason = checkPrArtifact(seg, action, prRepos());
      if (reason) return reason;
      return null;
    },
  },
  {
    id: 'gh.label.create-edit',
    match: (group, action) => group === 'label' && (action === 'create' || action === 'edit'),
    check: (seg, { action, projectSet, prRepos, cwdRepos, ghEnv }) => {
      const reason = checkLabelWrite(seg, action, { projectRepos: projectSet(), prRepos: prRepos(), cwdRepos, ghEnv });
      if (reason) return reason;
      return null;
    },
  },
  {
    id: 'gh.label.list',
    match: (group, action) => group === 'label' && action === 'list',
    check: (seg, { prRepos }) => {
      const reason = checkLabelList(seg, prRepos());
      if (reason) return reason;
      return null;
    },
  },
  {
    id: 'gh.api',
    match: (group) => group === 'api',
    check: (seg, { ghWrite, literalReason, projectSet, ctx, exec }) => {
      // gh fills {owner}, {repo} and {branch} from the cwd's repo: a write names its repo literally, so the workspace check applies.
      if (ghWrite && seg.slice(seg.indexOf('api') + 1).some((a) => GH_PLACEHOLDER.test(a))) {
        return 'gh api write with a {owner}, {repo} or {branch} placeholder is not allowed: gh fills it from the current directory\'s repo; write the owner/repo literally (review reply: gh api repos/<owner>/<repo>/pulls/<n>/comments/<id>/replies -f body="...")';
      }
      const improveRepos = new Set([...ctx.improveRepos, ctx.improveTarget].filter(Boolean).map((r) => r.toLowerCase()));
      const comment = checkCommentPost(seg, projectSet(), { repos: improveRepos, isImprovePr: (repo, n) => isImprovePr(exec, repo, n) });
      if (comment) return comment;
      if (comment === null) { if (literalReason) return literalReason; return null; }
      const branch = checkBranchCreate(seg, projectSet());
      if (branch) return branch;
      if (branch === null) { if (literalReason) return literalReason; return null; }
      const method = ghApiMethod(seg) ?? 'GET';
      if (method !== 'GET') return `gh api with method ${method} is not allowed`;
      if (seg.slice(seg.indexOf('api') + 1).some((a) => GH_API_FIELD.test(a))) return 'gh api with fields/input (implicit POST) is not allowed';
      if (seg.some((a) => /^(graphql)$/.test(a))) return 'gh api graphql is not allowed';
      return null;
    },
  },
];

/** Reason a gh segment is refused, or null when a row of GH_RULES allows it. */
export function checkGhSegment(seg, q) {
  const { projectSet, prRepos, improveAllowed, ctx, exec, cwdRepos, ghEnv, inLoop } = q;
  const sub = seg.slice(1).filter((a) => !a.startsWith('-'));
  const [group, action] = sub;
  const repoFlag = flagValue(seg, ['--repo', '-R']);
  // A gh write is checked once, on its literal words: a shell-expanded argument (a variable, $(...), a backquote)
  // or a loop around it hides what it does (22 label creates ran from a `while read` loop, 2026-12-28).
  const ghWrite = group === 'api' ? ghApiWrites(seg) : !GH_READS.has(`${group} ${action}`);
  const literalReason = !ghWrite ? null
    : seg.slice(1).some((a) => SHELL_EXPANSION.test(a))
      ? `gh ${[group, action].filter(Boolean).join(' ')} with a shell-expanded argument ($VAR, $(...), a backquote or a brace expansion such as {a,b}) cannot be checked; write every argument literally (text from a file: --body-file <path>), as one command`
      : inLoop ? `gh ${[group, action].filter(Boolean).join(' ')} inside a shell loop cannot be checked; run each command literally, one per call` : null;
  if (literalReason && group !== 'api') return literalReason;
  const rule = GH_RULES.find((r) => r.match(group, action));
  if (!rule) return `gh ${[group, action].filter(Boolean).join(' ')} is not allowed during a brief2app run`;
  return rule.check(seg, { group, action, repoFlag, ghWrite, literalReason, projectSet, prRepos, improveAllowed, ctx, exec, cwdRepos, ghEnv });
}
