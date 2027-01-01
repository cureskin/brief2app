// Proof of a change (ADR-033): every task PR carries a `verification-report` pull request artifact for its current head.
// This module holds the config (`proof` in the org config), the read of GitHub's artifact list through the
// `gh pr-artifact` extension, and the pure rule the PR digest applies: missing or stale proof is ROUTE to the developer,
// never MERGE. Publishing lives in lib/proof-publish.mjs.

export const ARTIFACT_NAME = 'verification-report';
export const EXTENSION = 'github/gh-pr-artifact';
export const WHEN_UNAVAILABLE = Object.freeze(['block', 'comment', 'skip']);
export const MARKER_PREFIX = 'brief2app-proof';
/** The label a human adds after reading the report (human decision 2027-01-01): the proof sign-off, separate from the PR review. */
export const APPROVAL_LABEL = 'proof-approved';
export const APPROVAL_LABEL_COLOR = '0e8a16';
export const APPROVAL_LABEL_DESCRIPTION = 'A human read the verification report of the head';

export const PROOF_DEFAULTS = Object.freeze({
  required: true,
  artifactName: ARTIFACT_NAME,
  whenUnavailable: 'comment',
  types: Object.freeze({
    api: Object.freeze({ minRequests: 1, extraSections: Object.freeze([]) }),
    ci: Object.freeze({ extraSections: Object.freeze([]) }),
    script: Object.freeze({ extraSections: Object.freeze([]) }),
    ui: Object.freeze({ minAttachments: 1, extraSections: Object.freeze([]) }),
  }),
  humanApproval: Object.freeze({ required: false, label: APPROVAL_LABEL, comment: true }),
});

/**
 * `proof` from the effective config merged over the defaults. A run whose effective config has no `proof` key began
 * before proof existed (the config is frozen at init-run): `required` is false, so its open PRs are never held back.
 */
export function proofConfig(proof) {
  if (proof == null || typeof proof !== 'object') return { ...merge({}), required: false, legacy: true };
  return merge(proof);
}

function merge(p) {
  const types = {};
  for (const [t, d] of Object.entries(PROOF_DEFAULTS.types)) types[t] = { ...d, ...(p.types?.[t] || {}) };
  return {
    required: p.required ?? PROOF_DEFAULTS.required,
    artifactName: p.artifactName ?? PROOF_DEFAULTS.artifactName,
    whenUnavailable: p.whenUnavailable ?? PROOF_DEFAULTS.whenUnavailable,
    types,
    humanApproval: { ...PROOF_DEFAULTS.humanApproval, ...(p.humanApproval || {}) },
    legacy: false,
  };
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
 * `present` (its commit is the head; `publishedAt` is that version's time), `stale` (`publishedFor`: another commit), `missing`, `unavailable` (`kind`:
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
  if (hit) return { status: 'present', number: hit.number ?? null, publishedAt: hit.updatedAt ?? null };
  if (mine.length) return { status: 'stale', publishedFor: String(mine[0].commitOid || '') || null, number: mine[0].number ?? null };
  return { status: 'missing' };
}

/** The first line of a PR comment that stands in for the artifact when artifacts are unavailable. */
export const commentMarker = (head, name = ARTIFACT_NAME) => `<!-- ${MARKER_PREFIX} head=${head} name=${name} -->`;

/** A PR comment (snapshot comments: `{ body }`) that carries the fallback marker for `head`. */
export const hasCommentProof = (comments, head, name = ARTIFACT_NAME) => (comments || []).some((c) => String(c?.body ?? '').trimStart().startsWith(commentMarker(head, name)));

/** When the newest marked fallback comment for `head` was posted (snapshot comments carry `createdAt`), else null. */
export function commentProofAt(comments, head, name = ARTIFACT_NAME) {
  const times = (comments || []).filter((c) => String(c?.body ?? '').trimStart().startsWith(commentMarker(head, name)) && c.createdAt).map((c) => c.createdAt);
  return times.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
}

const short = (s) => String(s || '').slice(0, 7);

const UNAVAILABLE_HINT = {
  'extension-missing': 'the gh-pr-artifact extension is not installed (b2a proof install)',
  'preview-off': 'the Pull Request Artifacts feature preview is not enabled for the account (the human enables it under Feature preview)',
};

/**
 * The digest's decision on a PR's proof, from the config, the remote read and the PR's comments. Returns
 * `{ state, reason, rule? }`: `off` (not required), `ok` (`reason` is the merge evidence), `route` (the developer
 * publishes: `rule` is `proof-missing`, `proof-stale` or `proof-comment`) or `wait` (nothing a developer can fix: a read
 * that has not happened or failed, or artifacts unavailable with `whenUnavailable: block`, which is for the human).
 */
export function proofDecision({ cfg, remote, head, comments }) {
  if (!cfg?.required) return { state: 'off', reason: 'proof not required' };
  const h = short(head);
  if (!remote) return { state: 'wait', reason: 'proof: not checked yet' };
  if (remote.status === 'present') return { state: 'ok', reason: `proof: ${cfg.artifactName} for ${h}` };
  if (remote.status === 'unknown') return { state: 'wait', reason: `proof: could not be read (${remote.reason})` };
  if (remote.status === 'stale') return { state: 'route', rule: 'proof-stale', reason: `${cfg.artifactName} is for ${short(remote.publishedFor) || 'another commit'}, the head is ${h}: publish it again for the head` };
  if (remote.status === 'missing') return { state: 'route', rule: 'proof-missing', reason: `no ${cfg.artifactName} for the head ${h}: publish it (b2a proof publish)` };
  const why = UNAVAILABLE_HINT[remote.kind] || remote.reason;
  if (cfg.whenUnavailable === 'skip') return { state: 'ok', reason: `proof: skipped, artifacts unavailable (${why})` };
  if (hasCommentProof(comments, head, cfg.artifactName)) return { state: 'ok', reason: `proof: ${cfg.artifactName} posted as a PR comment for ${h} (artifacts unavailable: ${why})` };
  if (cfg.whenUnavailable === 'block') return { state: 'wait', reason: `proof: artifacts unavailable, for the human: ${why}` };
  return { state: 'route', rule: 'proof-comment', reason: `artifacts unavailable (${why}): publish the ${cfg.artifactName} as a PR comment for the head ${h} (b2a proof publish does it)` };
}

const isBotLogin = (l) => /\[bot\]$/i.test(String(l ?? ''));
const ms = (t) => { const v = Date.parse(t ?? ''); return Number.isFinite(v) ? v : null; };

/**
 * The human sign-off of the proof (human decision 2027-01-01, `proof.humanApproval`): a label, default
 * `proof-approved`, that a human adds after reading the report, separate from the PR review. It is bound to the head:
 * it counts only when its newest `labeled` event (snapshot `labelEvents`) is later than both the head's proof (the
 * artifact version's `publishedAt`, or the marked fallback comment's time) and the head commit (`headCommittedAt`), and
 * its actor is not a bot or the run's own account (`selfLogin`). Asked only once the proof itself is `ok`. Returns
 * `{ state, reason, label }`: `off` (not required, or the proof is not ok yet), `ok` (`reason` is the merge evidence)
 * or `wait` (for the human).
 */
export function approvalDecision({ cfg, proof, snap, remote, selfLogin = null }) {
  const ha = cfg?.humanApproval;
  const label = ha?.label ?? APPROVAL_LABEL;
  if (!cfg?.required || !ha?.required || proof?.state !== 'ok') return { state: 'off', label, reason: 'proof sign-off not asked' };
  const h = short(snap?.head);
  const ask = `for the human: review the proof for ${h} and add the ${label} label`;
  if (!(snap?.labels || []).includes(label)) return { state: 'wait', label, reason: ask };
  const event = (snap.labelEvents || []).filter((e) => e.label === label && ms(e.at) !== null).sort((a, b) => ms(a.at) - ms(b.at)).at(-1);
  if (!event) return { state: 'wait', label, reason: `${ask} (the time the label was added could not be read)` };
  if (isBotLogin(event.actor) || (selfLogin && String(event.actor ?? '').toLowerCase() === String(selfLogin).toLowerCase())) {
    return { state: 'wait', label, reason: `${ask} (it was added by ${event.actor}, not by a human reviewer)` };
  }
  const published = remote?.status === 'present' ? remote.publishedAt : commentProofAt(snap.comments, snap.head, cfg.artifactName);
  const since = Math.max(ms(published) ?? -Infinity, ms(snap.headCommittedAt) ?? -Infinity);
  if (ms(event.at) <= since) return { state: 'wait', label, reason: `${ask} again (it was added before the proof for ${h})` };
  return { state: 'ok', label, reason: `proof approved: ${label} by ${event.actor ?? 'unknown'} for ${h}` };
}

/**
 * `proof enable` (2027-01-01): a run whose effective config was frozen before proof existed has no `proof` key, so
 * `proofConfig` turns proof off for it (legacy) even after the org and the human require proof. This records proof in
 * the run's effective config, with its provenance, through the CLI rather than a hand edit: `proof: { required: true }`
 * (the other keys take their defaults) when the key is absent, and `humanApproval.required: true` as well when
 * `humanApproval` is set. It never turns anything off and leaves a run that already has proof as it is, apart from
 * adding the sign-off. Returns `{ effective, changed }` (a new object; the input is not changed).
 */
export function enableProof(effective, { humanApproval = false, at = new Date().toISOString() } = {}) {
  const config = effective?.config || {};
  const before = config.proof;
  const proof = before && typeof before === 'object' ? { ...before } : { required: true };
  if (humanApproval) proof.humanApproval = { ...(proof.humanApproval || {}), required: true };
  const changed = JSON.stringify(proof) !== JSON.stringify(before ?? null);
  if (!changed) return { effective, changed: false };
  const why = before ? 'humanApproval.required turned on' : 'the run began before proof existed';
  return {
    effective: { ...effective, config: { ...config, proof }, provenance: { ...(effective?.provenance || {}), proof: `proof enable ${at} (${why})` } },
    changed: true,
  };
}
