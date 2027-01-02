// Proof of a change (ADR-033): every task PR carries a `verification-report` pull request artifact for its current head.
// This module holds the config (`proof` in the org config), the read of GitHub's artifact list through the
// `gh pr-artifact` extension, and the pure rule the PR digest applies: missing or stale proof is ROUTE to the developer,
// never MERGE. Publishing lives in lib/core/proof/proof-publish.mjs.
import path from 'node:path';
import { readJsonIfExists } from '../../util/fsutil.mjs';

export const ARTIFACT_NAME = 'verification-report';
export const EXTENSION = 'github/gh-pr-artifact';
export const WHEN_UNAVAILABLE = Object.freeze(['block', 'comment', 'skip']);
export const MARKER_PREFIX = 'brief2app-proof';

export const PROOF_DEFAULTS = Object.freeze({
  required: true,
  artifactName: ARTIFACT_NAME,
  whenUnavailable: 'comment',
  demoMarkers: Object.freeze(['Demo data', 'Sample data', 'Demo mode']),
  types: Object.freeze({
    api: Object.freeze({ extraSections: Object.freeze([]) }),
    ci: Object.freeze({ extraSections: Object.freeze([]) }),
    eval: Object.freeze({ extraSections: Object.freeze([]) }),
    script: Object.freeze({ extraSections: Object.freeze([]) }),
    ui: Object.freeze({ minAttachments: 1, extraSections: Object.freeze([]) }),
  }),
});

/**
 * `proof` from the effective config merged over the defaults. A run whose effective config has no `proof` key began
 * before proof existed (the config is frozen at init-run): `required` is false, so its open PRs are never held back.
 */
export function proofConfig(proof) {
  if (proof == null || typeof proof !== 'object') return { ...merge({}), required: false, legacy: true };
  return merge(proof);
}

/** `proofConfig` of a run: its frozen effective config, the one source `proof check`, `proof publish` and the PR watcher all read. */
export function proofConfigOfRun(runDir) {
  return proofConfig(readJsonIfExists(path.join(runDir, 'effective-config.json'))?.config?.proof);
}

function merge(p) {
  const types = {};
  for (const [t, d] of Object.entries(PROOF_DEFAULTS.types)) types[t] = { ...d, ...(p.types?.[t] || {}) };
  return {
    required: p.required ?? PROOF_DEFAULTS.required,
    artifactName: p.artifactName ?? PROOF_DEFAULTS.artifactName,
    whenUnavailable: p.whenUnavailable ?? PROOF_DEFAULTS.whenUnavailable,
    demoMarkers: [...(p.demoMarkers ?? PROOF_DEFAULTS.demoMarkers)],
    types,
    legacy: false,
  };
}

/** The problems `proof publish` recorded for the head's report (proof-records.json), or undefined when it recorded none. */
export function recordedProblems(runDir, key, head, name) {
  const r = readJsonIfExists(path.join(runDir, 'artifacts', 'proof-records.json'))?.prs?.[key];
  return r?.headSha === String(head).toLowerCase() && r.name === name && r.problems?.length ? r.problems : undefined;
}

/** The first line of a gh failure: stderr when there is one, else the message. */
const firstLine = (err) => String(err?.stderr || err?.message || err).trim().split('\n')[0].slice(0, 300);

/**
 * Why a `gh pr-artifact` call failed. `extension-missing`: gh does not know the command (install the extension);
 * `preview-off`: the account or repo has no access (the feature preview is not enabled for the account the run uses);
 * anything else (network, rate limit) is `error`. The wording of a disabled preview is not documented, so
 * `preview-off` is the best match on a 403 or 404 and the first line is always kept as the reason.
 */
export function classifyGhError(err) {
  const text = String(`${err?.stderr || ''}\n${err?.message || ''}`);
  const reason = firstLine(err);
  if (/unknown command|is not a (?:gh|valid) command|no such command|extension .*not (?:found|installed)/i.test(text) && /pr-artifact/i.test(text)) return { kind: 'extension-missing', reason };
  if (/not enabled|feature preview|preview|HTTP 40[34]|forbidden|not available|not accessible|Resource not accessible/i.test(text)) return { kind: 'preview-off', reason };
  return { kind: 'error', reason };
}

/**
 * Whether GitHub holds a `verification-report` for `head`: one `gh pr-artifact list <n> --commit all --json ...` read
 * (the newest retained version of each artifact whatever its commit). Returns `{ status, ... }`:
 * `present` (its commit is the head), `stale` (`publishedFor`: another commit), `missing`, `unavailable` (`kind`:
 * `extension-missing` or `preview-off`, `reason`) or `unknown` (the read failed for another reason: network, rate limit).
 */
export async function remoteStatus({ gh, repo, number, head, name = ARTIFACT_NAME }) {
  let raw;
  try {
    raw = await gh(['pr-artifact', 'list', String(number), '--repo', repo, '--commit', 'all', '--json', 'number,name,commitOid,updatedAt']);
  } catch (err) {
    const c = classifyGhError(err);
    return c.kind === 'error' ? { status: 'unknown', reason: c.reason } : { status: 'unavailable', kind: c.kind, reason: c.reason };
  }
  let list;
  try { list = JSON.parse(String(raw).trim() || '[]'); } catch { return { status: 'unknown', reason: 'gh pr-artifact list returned text that is not JSON' }; }
  if (!Array.isArray(list)) return { status: 'unknown', reason: 'gh pr-artifact list did not return a list' };
  const mine = list.filter((a) => a && a.name === name).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const want = String(head || '').toLowerCase();
  const hit = mine.find((a) => String(a.commitOid || '').toLowerCase() === want);
  if (hit) return { status: 'present', number: hit.number ?? null };
  if (mine.length) return { status: 'stale', publishedFor: String(mine[0].commitOid || '') || null, number: mine[0].number ?? null };
  return { status: 'missing' };
}

/** The first line of a PR comment that stands in for the artifact when artifacts are unavailable. */
export const commentMarker = (head, name = ARTIFACT_NAME) => `<!-- ${MARKER_PREFIX} head=${head} name=${name} -->`;

/** A PR comment (snapshot comments: `{ body }`) that carries the fallback marker for `head`. */
export const hasCommentProof = (comments, head, name = ARTIFACT_NAME) => (comments || []).some((c) => String(c?.body ?? '').trimStart().startsWith(commentMarker(head, name)));

const short = (s) => String(s || '').slice(0, 7);

const UNAVAILABLE_HINT = {
  'extension-missing': 'the gh-pr-artifact extension is not installed (b2a proof install)',
  'preview-off': 'the Pull Request Artifacts feature preview is not enabled for the account (the human enables it under Feature preview)',
};

/**
 * The digest's decision on a PR's proof, from the config, the remote read and the PR's comments. Returns
 * `{ state, reason, rule?, clean? }`: `off` (not required), `ok` (`reason` is the merge evidence; `clean: false` when the
 * report is there but `remote.problems` lists problems, which the human decides on with the PR approval), `route` (the developer
 * publishes: `rule` is `proof-missing`, `proof-stale` or `proof-comment`) or `wait` (nothing a developer can fix: a read
 * that has not happened or failed, or artifacts unavailable with `whenUnavailable: block`, which is for the human).
 */
export function proofDecision({ cfg, remote, head, comments }) {
  if (!cfg?.required) return { state: 'off', reason: 'proof not required' };
  const h = short(head);
  if (!remote) return { state: 'wait', reason: 'proof: not checked yet' };
  const found = (reason) => (remote.problems?.length
    ? { state: 'ok', clean: false, reason: `${reason}, not clean: ${remote.problems.length} problem(s) listed under "Proof problems", the human decides` }
    : { state: 'ok', reason });
  if (remote.status === 'present') return found(`proof: ${cfg.artifactName} for ${h}`);
  if (remote.status === 'unknown') return { state: 'wait', reason: `proof: could not be read (${remote.reason})` };
  if (remote.status === 'stale') return { state: 'route', rule: 'proof-stale', reason: `${cfg.artifactName} is for ${short(remote.publishedFor) || 'another commit'}, the head is ${h}: publish it again for the head` };
  if (remote.status === 'missing') return { state: 'route', rule: 'proof-missing', reason: `no ${cfg.artifactName} for the head ${h}: publish it (b2a proof publish)` };
  const why = UNAVAILABLE_HINT[remote.kind] || remote.reason;
  if (cfg.whenUnavailable === 'skip') return { state: 'ok', reason: `proof: skipped, artifacts unavailable (${why})` };
  if (hasCommentProof(comments, head, cfg.artifactName)) return found(`proof: ${cfg.artifactName} posted as a PR comment for ${h} (artifacts unavailable: ${why})`);
  if (cfg.whenUnavailable === 'block') return { state: 'wait', reason: `proof: artifacts unavailable, for the human: ${why}` };
  return { state: 'route', rule: 'proof-comment', reason: `artifacts unavailable (${why}): publish the ${cfg.artifactName} as a PR comment for the head ${h} (b2a proof publish does it)` };
}

/**
 * `proof enable` (2027-01-01): a run whose effective config was frozen before proof existed has no `proof` key, so
 * `proofConfig` turns proof off for it (legacy) even after the org and the human require proof. This records
 * `proof: { required: true }` (the other keys take their defaults) in the run's effective config, with its provenance,
 * through the CLI rather than a hand edit. It never turns anything off: a run that already has a `proof` key is left as
 * it is. Returns `{ effective, changed }` (a new object; the input is not changed).
 */
export function enableProof(effective, { at = new Date().toISOString() } = {}) {
  const config = effective?.config || {};
  if (config.proof != null) return { effective, changed: false };
  return {
    effective: {
      ...effective,
      config: { ...config, proof: { required: true } },
      provenance: { ...(effective?.provenance || {}), proof: `proof enable ${at} (the run began before proof existed)` },
    },
    changed: true,
  };
}
