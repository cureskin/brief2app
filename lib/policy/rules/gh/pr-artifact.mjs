import { parseRepo } from '../../../core/improve/improve-target.mjs';

/** The one gh extension a run may install (ADR-033): GitHub's own pull request artifacts extension. */
const PR_ARTIFACT_EXTENSION = 'github/gh-pr-artifact';

const PR_ARTIFACT_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/\d+(?:\/artifacts\/\d+)?\/?$/;

const PR_ARTIFACT_FLAGS = {
  publish: ['--name', '--body-file', '--body', '--attach', '--commit', '--type', '--repo', '-R'],
  list: ['--repo', '-R', '--json', '--jq', '--template', '--commit', '--limit', '--type'],
  view: ['--repo', '-R', '--json', '--jq', '--template', '--version'],
};

/** `gh extension ...`: only `gh extension install github/gh-pr-artifact`, with no flag (no --force, --pin or other source). */
export function checkExtension(seg) {
  if (seg.length === 4 && seg[1] === 'extension' && seg[2] === 'install' && seg[3] === PR_ARTIFACT_EXTENSION) return null;
  return `gh ${seg.slice(1).filter((a) => !a.startsWith('-')).slice(0, 2).join(' ')} is not allowed during a brief2app run; the one extension a run installs is: gh extension install ${PR_ARTIFACT_EXTENSION}`;
}

/**
 * `gh pr-artifact publish|list|view` (ADR-033): publish a PR's verification report and read the artifact list. The PR is
 * a number with `--repo`, or a github.com PR (artifact) URL, on one of the run's repos or the improvement target; a
 * stdin body (`--body-file -`), `--web`, and every other subcommand (`edit`, `delete`, `skill`) are refused, so an
 * artifact can be created or updated and nothing is deleted. Returns the reason, or null.
 */
export function checkPrArtifact(seg, action, allowedRepos) {
  const label = `gh pr-artifact ${action ?? ''}`.trim();
  if (!PR_ARTIFACT_FLAGS[action]) return `${label} is not allowed during a brief2app run; only publish, list and view`;
  const at = seg.indexOf(action);
  if (seg.slice(1, at).some((a) => a.startsWith('-'))) return `${label}: put options after the subcommand`;
  const rest = seg.slice(at + 1);
  const positional = [];
  const repos = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const flag = a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    if (PR_ARTIFACT_FLAGS[action].includes(flag)) {
      const value = flag === a ? rest[++i] : a.slice(flag.length + 1);
      if (value === undefined) return `${label}: ${flag} takes a value`;
      if (flag === '--body-file' && value === '-') return `${label}: --body-file - (stdin) is not allowed; write the report to a file`;
      if (flag === '--repo' || flag === '-R') repos.push(value);
      continue;
    }
    if (a.startsWith('-')) return `${label} option ${a} is not allowed`;
    positional.push(a);
  }
  if (!positional.length) return `${label} needs the pull request (a number with --repo, or its URL)`;
  const url = PR_ARTIFACT_URL.exec(positional[0]);
  if (positional[0].includes('/') && !url) return `${label}: the pull request must be a number or a https://github.com/<owner>/<repo>/pull/<n> URL`;
  if (!url && !/^\d+$/.test(positional[0])) return `${label}: the pull request must be a number or its URL, not ${positional[0]}`;
  if (action === 'list' && positional.length !== 1) return `${label} takes exactly one pull request`;
  const named = [...(url ? [url[1]] : []), ...repos.map((r) => parseRepo(r))].map((r) => r?.toLowerCase());
  if (!named.length) return `${label} needs an explicit --repo <owner/name> (or the PR URL) during a brief2app run`;
  const bad = named.find((r) => !r || !allowedRepos.has(r));
  if (bad !== undefined || named.some((r) => r !== named[0])) return `${label} against ${[...new Set(repos.concat(url ? [url[1]] : []))].join(', ')} is not allowed`;
  return null;
}
