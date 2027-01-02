// What kind of repo a file belongs to: the role the project profile records (system-map.json repos[].role) decides
// before any path rule does (ADR-040). A `ui` repo's code is UI code, so its proof type and its review need no
// guess from folder names; path rules apply only inside an `api` or mixed repo, or when there is no profile.
// A run with no profile declares the same two keys under `proof.repos.<repo>` of the org config.
// `evalPaths` (globs in the same entry) mark the prompt and eval-suite files whose change is proven by repeated eval runs.
import path from 'node:path';
import { readJsonIfExists } from '../../util/fsutil.mjs';
import { matchPath } from '../../util/glob.mjs';
import { isUiFile } from '../proof/ui-files.mjs';

export const ROLES = Object.freeze(['api', 'client', 'docs', 'infra', 'library', 'other', 'ui', 'worker']);

const RULES = [
  [/client/, 'client'],
  [/worker|\bjobs?\b|consumer|queue|cron/, 'worker'],
  [/librar|\bpackages?\b|\bsdk\b|shared/, 'library'],
  [/infra|terraform|deploy|devops|helm|k8s|kubernetes|pipeline/, 'infra'],
  [/\bdocs?\b|documentation/, 'docs'],
  [/\bui\b|front-?end|\bspa\b|mobile|portal|dashboard|console|storefront/, 'ui'],
  [/\bapi\b|back-?end|service|server/, 'api'],
  [/\bweb\b|\bapp\b/, 'ui'],
];

/** The role enum of a recorded role: an enum value stays, older free text ("generated client", "web app") is mapped, a mix or unknown text is `null` (path rules decide). */
export function normalizeRole(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return null;
  if (ROLES.includes(text)) return text;
  if (text === 'mixed') return null;
  const hits = new Set(RULES.filter(([re]) => re.test(text)).map(([, role]) => role));
  const kinds = new Set([...hits].filter((r) => r === 'ui' || r === 'api'));
  if (kinds.size === 2) return null;
  const first = RULES.find(([re]) => re.test(text));
  return first ? first[1] : 'other';
}

/**
 * `{ role, evalPaths }` of a repo: from the project profile of the run (its system-map.json) when the repo is in it,
 * else from `proof.repos.<repo>` of the run's effective config (a run with no profile, such as a greenfield one),
 * else null.
 */
export function repoInfo(runDir, repoName) {
  const state = readJsonIfExists(path.join(runDir, 'run-state.json'));
  const map = state?.profileDir ? readJsonIfExists(path.join(state.profileDir, 'system-map.json')) : null;
  const repo = (map?.repos ?? []).find((r) => r.name === repoName);
  if (repo) return { role: normalizeRole(repo.role), evalPaths: repo.evalPaths ?? [] };
  const declared = readJsonIfExists(path.join(runDir, 'effective-config.json'))?.config?.proof?.repos?.[repoName];
  return declared ? { role: normalizeRole(declared.role), evalPaths: declared.evalPaths ?? [] } : null;
}

/** Whether a file of a repo is a prompt or eval-suite file the profile marked. */
export const isEvalFile = (file, info) => (info?.evalPaths ?? []).some((g) => matchPath(g, file));

/** Whether a changed code file of a repo is UI code: by role when the profile knows it, else by the path rule. */
export function isUiFileIn(file, info) {
  const role = info?.role ?? null;
  if (role === 'ui') return true;
  if (role === null || role === 'api') return isUiFile(file);
  return false;
}
