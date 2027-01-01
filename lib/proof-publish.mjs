// `brief2app proof publish|check|install` (ADR-033): publish a developer's verification report as a pull request
// artifact for the PR's head, after the report is validated for its change types and scrubbed of tokens, cookies and
// personal data; check that a PR has proof for its head; keep the record in the run. GitHub is reached only through
// `gh` (the `gh pr-artifact` extension, `gh pr view`, `gh pr comment`), injected so tests use a fake.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readJsonIfExists, writeJson } from './fsutil.mjs';
import { assertValid } from './validate.mjs';
import { parsePrKey } from './pr-threads.mjs';
import { watchedPrs, recordedState } from './pr-watch.mjs';
import {
  APPROVAL_LABEL_COLOR, APPROVAL_LABEL_DESCRIPTION, EXTENSION, commentMarker, classifyGhError, proofConfig, proofDecision, remoteStatus,
} from './proof.mjs';
import {
  HEAD_PLACEHOLDER, PROOF_TYPES, classifyFiles, missingTypes, replaceImages, scrubText, validateAttachments, validateReport,
} from './proof-report.mjs';

/** Exit codes of `proof check` and `proof publish` (1 stays for errors, 64 for usage). */
export const EXIT_PROOF_ROUTE = 4;
export const EXIT_PROOF_WAIT = 5;
const COMMENT_MAX = 60000;
/** First line of the one sticky PR comment that asks the human to sign off the proof of the head. */
export const SIGN_OFF_MARKER = '<!-- brief2app-proof-approval -->';

/** A report or attachment that must not be published: `errors` lists every reason. */
export class ProofError extends Error {
  constructor(errors) {
    super(`not published: ${errors.length} problem(s)\n  - ${errors.join('\n  - ')}`);
    this.errors = errors;
  }
}

const runGh = (args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 64 << 20 });
const runGit = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000, maxBuffer: 64 << 20 });

const files = (runDir) => ({
  tracker: path.join(runDir, 'artifacts', 'pr-tracker.json'),
  records: path.join(runDir, 'artifacts', 'proof-records.json'),
  proofDir: (p) => path.join(runDir, 'artifacts', 'proof', `${p.owner}__${p.name}__${p.number}`),
});

/** Install the extension (`gh extension install github/gh-pr-artifact`): the one extension brief2app installs. */
export async function installExtension({ gh = runGh } = {}) {
  try {
    await gh(['extension', 'install', EXTENSION]);
  } catch (err) {
    if (/already installed/i.test(String(err?.stderr || err?.message))) return { installed: false, already: true };
    throw new Error(`could not install ${EXTENSION}: ${classifyGhError(err).reason}. Run: gh extension install ${EXTENSION}`, { cause: err });
  }
  return { installed: true };
}

async function prView(gh, p, fields) {
  return JSON.parse(await gh(['pr', 'view', String(p.number), '--repo', p.repo, '--json', fields]));
}

/** Write the proof record of a PR in `proof-records.json` and mirror its head into the tracker entry when there is one. */
export function recordProof(runDir, p, record) {
  const f = files(runDir);
  const records = readJsonIfExists(f.records) || { prs: {} };
  records.prs = { ...(records.prs || {}), [p.key]: record };
  writeJson(f.records, assertValid('proof-records.schema.json', records, 'proof-records'));
  const tracker = readJsonIfExists(f.tracker);
  const prs = tracker && (tracker.prs && typeof tracker.prs === 'object' ? tracker.prs : tracker);
  if (prs && prs[p.key] && typeof prs[p.key] === 'object') {
    prs[p.key].proof = { name: record.name, headSha: record.headSha, mode: record.mode, publishedAt: record.publishedAt };
    writeJson(f.tracker, tracker);
  }
}

/** Create label `name` on `repo` when it is missing (`already exists` is fine). Returns null, or why it could not be created. */
export async function ensureLabel({ gh, repo, name, color, description }) {
  try {
    await gh(['label', 'create', name, '--repo', repo, '--color', color, '--description', description]);
    return null;
  } catch (err) {
    return /already exists/i.test(String(`${err?.stderr || ''} ${err?.message || ''}`)) ? null : classifyGhError(err).reason;
  }
}

export const signOffText = (head, label) => `${SIGN_OFF_MARKER}
Proof updated for ${head.slice(0, 7)}: please review the verification report and add the \`${label}\` label. Report issues as review comments on the PR; they become a fix round, and the next proof asks again.`;

/**
 * After a proof is published for `head` with `proof.humanApproval.required` (human decision 2027-01-01): create the
 * sign-off label on the repo when missing, remove it from the PR when it is there (it signed off an earlier report; the
 * digest would not count it anyway), and post or update the one sticky comment that asks the human to read the new
 * report and add the label (`humanApproval.comment`). A failure here never undoes the publish: it is a warning.
 * Returns `{ signOff, warnings }` (`signOff` null when the sign-off is not required).
 */
export async function resetSignOff({ gh, p, cfg, head, labels }) {
  const ha = cfg.humanApproval;
  if (!cfg.required || !ha?.required) return { signOff: null, warnings: [] };
  const warnings = [];
  const signOff = { label: ha.label, removed: false, comment: null };
  const why = await ensureLabel({ gh, repo: p.repo, name: ha.label, color: APPROVAL_LABEL_COLOR, description: APPROVAL_LABEL_DESCRIPTION });
  if (why) warnings.push(`could not create the ${ha.label} label on ${p.repo}: ${why}`);
  if ((labels || []).some((l) => (l?.name ?? l) === ha.label)) {
    try {
      await gh(['pr', 'edit', String(p.number), '--repo', p.repo, '--remove-label', ha.label]);
      signOff.removed = true;
    } catch (err) {
      warnings.push(`could not remove the ${ha.label} label: ${classifyGhError(err).reason} (the digest does not count it: it was added before this proof)`);
    }
  }
  if (ha.comment) {
    const body = signOffText(head, ha.label);
    try {
      const ids = String(await gh(['api', `repos/${p.repo}/issues/${p.number}/comments`, '--paginate', '--jq', `.[] | select(.body | startswith("${SIGN_OFF_MARKER}")) | .id`])).split('\n').map((x) => x.trim()).filter(Boolean);
      if (ids.length) {
        await gh(['api', '-X', 'PATCH', `repos/${p.repo}/issues/comments/${ids.at(-1)}`, '-f', `body=${body}`]);
        signOff.comment = 'updated';
      } else {
        await gh(['api', `repos/${p.repo}/issues/${p.number}/comments`, '-f', `body=${body}`]);
        signOff.comment = 'created';
      }
    } catch (err) {
      warnings.push(`could not post the sign-off comment: ${classifyGhError(err).reason}`);
    }
  }
  return { signOff, warnings };
}

const commentText = (text, head, name, keptAt) => `${commentMarker(head, name)}
> Pull request artifacts are unavailable for this account, so the ${name} is posted as a comment. Attachments were not uploaded; they are kept at \`${keptAt}\` in the run.

${replaceImages(text, (alt, dest) => `*[screenshot: ${alt} (${path.basename(dest)})]*`)}`;

/**
 * Publish `reportFile` as the PR's verification report. Steps: read the PR head from GitHub (the PR must be open and,
 * with `repoDir`, the checkout must be at that head and its changed files must be covered by `types`), fill the head sha,
 * validate the report and attachments, scrub, then `gh pr-artifact publish ... --commit <head>` (installing the
 * extension once when it is missing). When artifacts are unavailable, `proof.whenUnavailable` decides: `comment` posts
 * the report as a PR comment with a marker, `skip` records nothing, `block` stops with `blocked: true`. After the
 * publish it reads the list back and refuses a result that does not show the head, then resets the human sign-off
 * (`resetSignOff`, only with `proof.humanApproval.required`). Returns the record.
 */
export async function publishProof({
  runDir, key, reportFile, attach = [], types, repoDir = null, base = null, cfg = proofConfig(null), gh = runGh, git = runGit, now = Date.now, install = true, cwd = process.cwd(),
}) {
  const p = parsePrKey(key);
  if (!p) throw new Error(`not a PR key: ${key} (use owner/repo#n)`);
  const declared = [...new Set(types)].sort();
  if (!declared.length || declared.some((t) => !PROOF_TYPES.includes(t))) throw new Error(`--type takes ${PROOF_TYPES.join(', ')} (comma separated)`);
  const pr = await prView(gh, p, 'headRefOid,baseRefName,state,url,labels');
  if (pr.state !== 'OPEN') throw new Error(`${p.key} is ${pr.state}: proof is published for an open PR`);
  const head = String(pr.headRefOid).toLowerCase();
  const errors = [];
  const warnings = [];
  if (repoDir) {
    const local = String(git(['-C', repoDir, 'rev-parse', 'HEAD'])).trim().toLowerCase();
    if (local !== head) errors.push(`the checkout is at ${local.slice(0, 7)} but the PR head is ${head.slice(0, 7)}: push (and merge the default branch) first, then publish`);
    const changed = String(git(['-C', repoDir, 'diff', '--name-only', `${base || `origin/${pr.baseRefName}`}...HEAD`])).split('\n').filter(Boolean);
    const lacking = missingTypes(declared, classifyFiles(changed));
    if (lacking.length) errors.push(`the changed files need ${lacking.join(' and ')} proof but --type is ${declared.join(',')}`);
  } else {
    warnings.push('changed files not checked: pass --repo <worktree> so the declared type is compared with the diff');
  }

  const reportAbs = path.resolve(cwd, reportFile);
  const reportDir = path.dirname(reportAbs);
  const attachments = attach.map((a) => path.resolve(cwd, a));
  const text = fs.readFileSync(reportAbs, 'utf8').split(HEAD_PLACEHOLDER).join(head);
  errors.push(...validateAttachments(attachments));
  const v = validateReport(text, { types: declared, head, cfg, reportDir, attachments });
  errors.push(...v.errors);
  warnings.push(...v.warnings);
  const scrub = scrubText(text);
  if (scrub.left.length) errors.push(`the report holds secret-looking values (${scrub.left.join(', ')}): remove them, proof uses mock data only`);
  if (errors.length) throw new ProofError(errors);

  const f = files(runDir);
  const scratch = path.join(reportDir, `.${path.basename(reportAbs, '.md')}.${crypto.randomBytes(4).toString('hex')}.scrubbed.md`);
  const record = {
    name: cfg.artifactName, headSha: head, mode: 'artifact', types: declared, passed: v.counts.passed, failed: v.counts.failed,
    attachments: attachments.length, scrubbed: scrub.changed, publishedAt: new Date(now()).toISOString(),
  };
  try {
    fs.writeFileSync(scratch, scrub.text);
    const publishArgs = ['pr-artifact', 'publish', pr.url, '--name', cfg.artifactName, '--body-file', scratch, '--commit', head, ...attachments.flatMap((a) => ['--attach', a])];
    let failure = null;
    let out = null;
    for (let attempt = 0; attempt < 2 && out === null; attempt++) {
      try {
        out = String(await gh(publishArgs));
      } catch (err) {
        failure = classifyGhError(err);
        if (failure.kind === 'extension-missing' && install && attempt === 0) { await installExtension({ gh }); continue; }
        if (failure.kind === 'error') throw new Error(`gh pr-artifact publish failed: ${failure.reason}${err?.stdout ? `\n${String(err.stdout).trim()}` : ''}`, { cause: err });
        break;
      }
    }
    if (out === null) return await fallback({ failure, cfg, p, record, scrub, head, attachments, f, gh, reportDir, warnings, runDir, labels: pr.labels });
    const [status, number] = out.trim().split('\n')[0].split('\t');
    if (!/^(created|updated|restored|skipped)$/.test(status || '')) throw new Error(`gh pr-artifact publish returned an unexpected result: ${out.trim().slice(0, 200)}`);
    const check = await remoteStatus({ gh, repo: p.repo, number: p.number, head, name: cfg.artifactName });
    if (check.status !== 'present') throw new Error(`published, but the artifact list does not show ${cfg.artifactName} for ${head.slice(0, 7)} (${check.status})`);
    Object.assign(record, { artifactNumber: Number(number) || check.number || null });
    recordProof(runDir, p, record);
    const reset = await resetSignOff({ gh, p, cfg, head, labels: pr.labels });
    return { pr: p.key, mode: 'artifact', status, ...record, ...(reset.signOff ? { signOff: reset.signOff } : {}), warnings: [...warnings, ...reset.warnings], degraded: false };
  } finally {
    fs.rmSync(scratch, { force: true });
  }
}

async function fallback({ failure, cfg, p, record, scrub, head, attachments, f, gh, reportDir, warnings, runDir, labels }) {
  const why = `${failure.kind}: ${failure.reason}`;
  if (cfg.whenUnavailable === 'block') {
    return { pr: p.key, mode: null, blocked: true, degraded: true, head, reason: why, warnings, next: 'The human enables the Pull Request Artifacts feature preview for the GitHub account this run uses (Settings > Feature preview) and the extension is installed (b2a proof install); then publish again.' };
  }
  if (cfg.whenUnavailable === 'skip') {
    return { pr: p.key, mode: null, skipped: true, degraded: true, head, reason: why, warnings: [...warnings, 'proof.whenUnavailable is skip: nothing was published or recorded'] };
  }
  const kept = path.join(f.proofDir(p), head.slice(0, 7));
  fs.mkdirSync(kept, { recursive: true });
  for (const a of attachments) fs.copyFileSync(a, path.join(kept, path.basename(a)));
  const body = commentText(scrub.text, head, cfg.artifactName, path.relative(runDir, kept));
  if (body.length > COMMENT_MAX) throw new Error(`artifacts are unavailable (${why}) and the report is ${body.length} characters, over the ${COMMENT_MAX} a PR comment takes: shorten it`);
  const bodyFile = path.join(reportDir, `.${crypto.randomBytes(4).toString('hex')}.comment.md`);
  try {
    fs.writeFileSync(bodyFile, body);
    await gh(['pr', 'comment', String(p.number), '--repo', p.repo, '--body-file', bodyFile]);
  } finally {
    fs.rmSync(bodyFile, { force: true });
  }
  Object.assign(record, { mode: 'comment', degraded: why });
  recordProof(runDir, p, record);
  const reset = await resetSignOff({ gh, p, cfg, head, labels });
  return { pr: p.key, status: 'commented', ...record, ...(reset.signOff ? { signOff: reset.signOff } : {}), warnings: [...warnings, ...reset.warnings, `artifacts unavailable (${why}): the report is a PR comment and the attachments stayed in ${kept}`], degraded: true };
}

/**
 * Proof state of one PR for its head: the artifact list plus, when artifacts are unavailable, the PR's comments.
 * Returns `{ pr, head, state, status, reason, rule? }` (`state`: ok, route, wait or off, from `proofDecision`).
 */
export async function checkProof({ key, cfg = proofConfig(null), head = null, gh = runGh }) {
  const p = parsePrKey(key);
  if (!p) throw new Error(`not a PR key: ${key} (use owner/repo#n)`);
  const view = head ? { headRefOid: head, comments: null } : await prView(gh, p, 'headRefOid');
  const h = String(view.headRefOid).toLowerCase();
  if (!cfg.required) return { pr: p.key, head: h, ...proofDecision({ cfg, remote: null, head: h, comments: [] }), status: 'off' };
  const remote = await remoteStatus({ gh, repo: p.repo, number: p.number, head: h, name: cfg.artifactName });
  const comments = remote.status === 'unavailable' ? (await prView(gh, p, 'comments')).comments : [];
  return { pr: p.key, head: h, status: remote.status, ...(remote.kind ? { kind: remote.kind } : {}), ...proofDecision({ cfg, remote, head: h, comments }) };
}

/** `checkProof` for every open PR of the run's tracker (the watcher's list). */
export async function checkRun({ runDir, cfg, gh = runGh }) {
  const tracker = readJsonIfExists(files(runDir).tracker);
  const prs = tracker && (tracker.prs && typeof tracker.prs === 'object' ? tracker.prs : tracker);
  const open = watchedPrs(tracker).filter((w) => !recordedState(prs[w.key]));
  const results = [];
  for (const w of open) results.push(await checkProof({ key: w.key, cfg, gh }));
  return results;
}
