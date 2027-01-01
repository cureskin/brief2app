/** gh commands the guard allows that only read; every other allowed gh command writes to GitHub. */
export const GH_READS = new Set(['auth status', 'repo view', 'pr view', 'pr list', 'pr checks', 'pr-artifact list', 'pr-artifact view', 'label list', 'run view', 'run list']);
