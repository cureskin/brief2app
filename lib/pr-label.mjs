// The label every pull request opened through brief2app carries (human decision 2026-12-31, ADR-039): run PRs of
// developers and fix rounds, org-config PRs, self-improvement PRs and the plugin's own improve/* PRs. One place for the
// name, its colour and description, the flag parser the git guard uses and the command that creates it.
export const PR_LABEL = 'brief2app';
export const PR_LABEL_COLOR = '5319e7';
export const PR_LABEL_DESCRIPTION = 'Opened through brief2app';

/** Every label named by `--label`, `-l` (`-l x`, `-lx`, `-l=x`) and `--label=x`, a comma list split into its names. */
export function labelValues(args) {
  const out = [];
  const add = (v) => { if (v !== undefined) out.push(...String(v).split(',').map((s) => s.trim()).filter(Boolean)); };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a === '--label' || a === '-l') add(args[++i]);
    else if (a.startsWith('--label=')) add(a.slice('--label='.length));
    else if (a.startsWith('-l=')) add(a.slice(3));
    else if (/^-l[^-=]/.test(a)) add(a.slice(2));
  }
  return out;
}

/** Whether the arguments of a `gh pr create` carry the brief2app label. */
export const hasPrLabel = (args) => labelValues(args).includes(PR_LABEL);

/** The one-time command that creates the label on `repo` (a repo where brief2app may open pull requests). */
export const labelCreateCommand = (repo) => `gh label create ${PR_LABEL} --repo ${repo} --color ${PR_LABEL_COLOR} --description "${PR_LABEL_DESCRIPTION}"`;
