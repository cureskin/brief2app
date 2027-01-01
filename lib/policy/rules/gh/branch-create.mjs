const REF_CREATE_ENDPOINT = /^\/?repos\/([^/]+\/[^/]+)\/git\/refs$/;

const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*\.lock$)[A-Za-z0-9._/-]+(?<![/.])$/;

/**
 * `gh api` POST to repos/<owner>/<repo>/git/refs that creates a new branch on a workspace repo, e.g. the deploy
 * branches (test, release-candidate, staging.dist, production) a human asks for. GitHub refuses the call when the
 * ref already exists, so it can only add a branch, never move or overwrite one; updating (PATCH) and deleting refs
 * stay denied. Returns undefined when the command is not this endpoint, null when allowed, else the reason.
 * Allowed: exactly `-f ref=refs/heads/<name>` and `-f sha=<40-hex>`, optional -X/--method POST, --jq/-q, --silent.
 */
export function checkBranchCreate(seg, projectRepos) {
  const args = seg.slice(seg.indexOf('api') + 1);
  let endpoint; let method; const fields = []; let other = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const [flag, inline] = a.startsWith('-') && a.includes('=') && !/^-[a-zA-Z]$/.test(a.split('=')[0]) ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    const value = () => (inline !== undefined ? inline : args[++i]);
    if (flag === '-X' || flag === '--method') method = String(value()).toUpperCase();
    else if (flag === '-f' || flag === '--raw-field') fields.push(String(value()));
    else if (flag === '--jq' || flag === '-q') value();
    else if (flag === '--silent') { /* no output */ }
    else if (a.startsWith('-')) other = other || a;
    else if (endpoint === undefined) endpoint = a;
    else other = other || a;
  }
  const m = REF_CREATE_ENDPOINT.exec(endpoint || '');
  if (!m) return undefined;
  if ((method ?? (fields.length ? 'POST' : 'GET')) !== 'POST') return undefined;
  if (!projectRepos.has(m[1].toLowerCase())) return `gh api branch create against ${m[1]} is not allowed (workspace repos only)`;
  if (other) return `gh api branch create: ${other} is not allowed (only -f ref=refs/heads/<name> -f sha=<sha>, -X POST, --jq, --silent)`;
  const byKey = new Map(fields.map((f) => [f.slice(0, f.indexOf('=')), f.slice(f.indexOf('=') + 1)]));
  if (fields.length !== 2 || !byKey.has('ref') || !byKey.has('sha')) return 'gh api branch create takes exactly two fields: -f ref=refs/heads/<name> -f sha=<sha>';
  const ref = byKey.get('ref');
  if (!ref.startsWith('refs/heads/') || !BRANCH_NAME.test(ref.slice('refs/heads/'.length))) return `gh api branch create: ${ref} is not a valid refs/heads/<branch>`;
  if (!/^[0-9a-f]{40}$/i.test(byKey.get('sha'))) return 'gh api branch create: sha must be a full 40-character commit sha';
  return null;
}
