import { parseRepo } from '../../../core/improve/improve-target.mjs';
import { PR_LABEL, hasPrLabel, labelCreateCommand } from '../../../core/delivery/pr-label.mjs';

const LABEL_VALUE_FLAGS = {
  create: { '--color': 'color', '-c': 'color', '--description': 'description', '-d': 'description', '--repo': 'repo', '-R': 'repo' },
  edit: { '--color': 'color', '-c': 'color', '--description': 'description', '-d': 'description', '--name': 'name', '-n': 'name', '--repo': 'repo', '-R': 'repo' },
};

/**
 * `gh label create|edit` (human decision 2026-12-28: a run task created the labels of the human's label guide).
 * The repo is `--repo`/`-R`, else the cwd's: every GitHub remote of the cwd (and of each earlier `cd` target) must be
 * allowed, and GH_REPO/GH_HOST must not be set; when it cannot be determined, it is refused.
 * Run repos (`projectRepos`): create and edit any label. The other repos where brief2app opens pull requests
 * (`prRepos`: the improvement target and the user's fork, human decision 2026-12-31): only `gh label create brief2app`,
 * so the label every brief2app PR carries (ADR-039) can be created there once.
 * Allowed: one literal label name, --color <hex>, --description, --repo, and for edit --name; never `create --force`
 * (it overwrites an existing label's colour and description; `gh label edit` is the way to change one), and never
 * `gh label delete` or `clone` (refused as any other gh command). Literal arguments only: the caller refuses shell
 * expansions in gh writes before this runs.
 * opts: {projectRepos: Set<lowercase owner/repo>, prRepos: Set<lowercase owner/repo> (defaults to projectRepos),
 * cwdRepos: () => string[]|null, ghEnv: string|null (why GH_REPO/GH_HOST cannot be trusted)}. Returns null when allowed, else the reason.
 */
export function checkLabelWrite(seg, action, { projectRepos, prRepos = projectRepos, cwdRepos, ghEnv }) {
  const at = seg.indexOf(action, seg.indexOf('label') + 1);
  if (seg.slice(1, at).some((a) => a.startsWith('-'))) return `gh label ${action}: put options after the subcommand`;
  const flags = LABEL_VALUE_FLAGS[action];
  const values = {};
  const positional = [];
  const rest = seg.slice(at + 1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (action === 'create' && (a === '--force' || a === '-f' || a.startsWith('--force='))) {
      return 'gh label create --force is not allowed: it overwrites an existing label\'s colour and description; change an existing label with gh label edit';
    }
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    if (Object.hasOwn(flags, flag)) {
      const v = inline !== undefined ? inline : rest[++i];
      if (v === undefined || (inline === undefined && v.startsWith('-') && flags[flag] !== 'description')) return `gh label ${action} ${flag} takes a value`;
      values[flags[flag]] = v;
      continue;
    }
    if (a === '--') { positional.push(...rest.slice(i + 1)); break; }
    if (a.startsWith('-')) return `gh label ${action} option ${a} is not allowed (only ${Object.keys(flags).filter((f) => f.startsWith('--')).join(', ')})`;
    positional.push(a);
  }
  if (positional.length !== 1 || !positional[0]) return `gh label ${action} takes exactly one label name`;
  if (values.color !== undefined && !/^#?[0-9a-fA-F]{6}$/.test(values.color)) return `gh label ${action}: --color must be a 6-digit hex colour, not ${values.color}`;
  const where = [...new Set([...projectRepos, ...prRepos])].join(', ') || 'none resolved';
  const scope = (repos) => {
    const only = repos.filter((r) => !projectRepos.has(r));
    if (only.length && (action !== 'create' || positional[0] !== PR_LABEL)) return `gh label ${action} ${positional[0]} on ${only[0]} is not allowed: outside the run's repos only \`gh label create ${PR_LABEL}\` is`;
    return null;
  };
  if (values.repo !== undefined) {
    const repo = parseRepo(values.repo)?.toLowerCase();
    if (!repo || !prRepos.has(repo)) return `gh label ${action} against ${values.repo} is not allowed (the repos where pull requests may be opened: ${where})`;
    return scope([repo]);
  }
  if (ghEnv) return `gh label ${action} without --repo is not allowed when ${ghEnv}; pass --repo <owner/name> of a repo where pull requests may be opened`;
  const repos = cwdRepos();
  if (!repos?.length) return `gh label ${action}: the target repo cannot be determined from the working directory; pass --repo <owner/name> of a repo where pull requests may be opened`;
  const other = repos.find((r) => !prRepos.has(r));
  if (other) return `gh label ${action} in a repo whose remotes include ${other} is not allowed (the repos where pull requests may be opened: ${where}); pass --repo <owner/name>`;
  return scope(repos);
}

const LABEL_LIST_FLAGS = new Set(['--repo', '-R', '--json', '--jq', '-q', '--limit', '-L', '--search', '-S']);

/**
 * `gh label list --repo <owner/repo>`: read-only, so an agent can check whether the brief2app label exists before
 * creating it (human decision 2026-12-31). Explicit --repo on a repo where pull requests may be opened; output
 * flags only (--json, --jq, --limit, --search); no --web.
 */
export function checkLabelList(seg, prRepos) {
  const at = seg.indexOf('list', seg.indexOf('label') + 1);
  if (seg.slice(1, at).some((a) => a.startsWith('-'))) return 'gh label list: put options after the subcommand';
  const rest = seg.slice(at + 1);
  let repo;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const flag = a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    if (!a.startsWith('-')) return `gh label list takes no argument, not ${a}`;
    if (!LABEL_LIST_FLAGS.has(flag)) return `gh label list option ${a} is not allowed (only ${[...LABEL_LIST_FLAGS].filter((f) => f.startsWith('--')).join(', ')})`;
    const v = flag === a ? rest[++i] : a.slice(flag.length + 1);
    if (v === undefined) return `gh label list ${flag} takes a value`;
    if (flag === '--repo' || flag === '-R') repo = v;
  }
  if (repo === undefined) return 'gh label list needs an explicit --repo <owner/name> during a brief2app run';
  const parsed = parseRepo(repo)?.toLowerCase();
  if (!parsed || !prRepos.has(parsed)) return `gh label list against ${repo} is not allowed (the repos where pull requests may be opened: ${[...prRepos].join(', ') || 'none resolved'})`;
  return null;
}

/** `gh pr create` must carry the brief2app label (human decision 2026-12-31, ADR-039); the reason names the fix. */
export function checkPrCreateLabel(seg, repoFlag) {
  if (hasPrLabel(seg.slice(1))) return null;
  const repo = parseRepo(repoFlag ?? '') || '<owner/repo>';
  return `gh pr create must carry the ${PR_LABEL} label (human rule 2026-12-31: every brief2app pull request does): add --label ${PR_LABEL}. If the label does not exist on ${repo} yet, create it once with \`${labelCreateCommand(repo)}\` (\`gh label list --repo ${repo}\` shows what exists), then run gh pr create again with --label ${PR_LABEL}`;
}
