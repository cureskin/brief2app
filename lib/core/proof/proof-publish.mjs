// `brief2app proof publish|check|install` (ADR-033): publish a developer's verification report as a pull request
// artifact for the PR's head: the report is validated for its change types (problems are listed in it, they never stop
// the upload) and scrubbed of tokens, cookies and personal data; check that a PR has proof for its head; keep the record in the run. GitHub is reached only through
// `gh` (the `gh pr-artifact` extension, `gh pr view`, `gh pr comment`), injected so tests use a fake.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readJsonIfExists, sha256File, writeJson } from '../../util/fsutil.mjs';
import { assertValid } from '../../util/validate.mjs';
import { parsePrKey } from '../delivery/pr-threads.mjs';
import { applyCapture } from './proof-capture.mjs';
import { watchedPrs, recordedState } from '../delivery/pr-watch.mjs';
import { repoInfo } from '../project/repo-roles.mjs';
import {
  EXTENSION, commentMarker, classifyGhError, proofConfig, proofConfigOfRun, proofDecision, carryProof, recordOf, remoteStatus,
} from './proof.mjs';
import {
  HEAD_PLACEHOLDER, IMAGE_EXT, MAX_ATTACHMENTS, PROOF_TYPES, classifyFiles, imageRefs, missingTypes, provenFiles, replaceImages, scrubText,
  unsafeAttachment, validateAttachments, validateReport, withProblems,
} from './proof-report.mjs';

/** Exit codes of `proof check` and `proof publish` (1 stays for errors, 64 for usage). */
export const EXIT_PROOF_ROUTE = 4;
export const EXIT_PROOF_WAIT = 5;
const COMMENT_MAX = 60000;

/** A report or attachment that is unsafe to upload (secrets, personal data): `errors` lists every reason. */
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

const commentText = (text, head, name, keptAt) => `${commentMarker(head, name)}
> Pull request artifacts are unavailable for this account, so the ${name} is posted as a comment. Attachments were not uploaded; they are kept at \`${keptAt}\` in the run.

${replaceImages(text, (alt, dest) => `*[screenshot: ${alt} (${path.basename(dest)})]*`)}`;

/**
 * Publish `reportFile` as the PR's verification report. Steps: read the PR head from GitHub (the PR must be open and,
 * with `repoDir`, the checkout must be at that head and its changed files must be covered by `types`), fill the head sha,
 * validate the report and attachments, scrub, then `gh pr-artifact publish ... --commit <head>` (installing the
 * extension once when it is missing). Validation problems never stop the upload: they are listed in the report under
 * "## Proof problems", in the result's `problems` and in the record, and the result's `status` is
 * `uploaded_with_problems`. An attachment that cannot be uploaded is left out and listed. Only unsafe content
 * (secret-looking values, an SVG with tokens or personal data) throws `ProofError`. When artifacts are unavailable, `proof.whenUnavailable` decides: `comment` posts
 * the report as a PR comment with a marker, `skip` records nothing, `block` stops with `blocked: true`. After the
 * publish it reads the list back and fails on a result that does not show the head. Returns the record.
 */
export async function publishProof({
  runDir, key, reportFile, attach = [], types, repoDir = null, base = null, cfg = proofConfigOfRun(runDir), gh = runGh, git = runGit, now = Date.now, install = true, cwd = process.cwd(),
}) {
  const p = parsePrKey(key);
  if (!p) throw new Error(`not a PR key: ${key} (use owner/repo#n)`);
  const declared = [...new Set(types)].sort();
  if (!declared.length || declared.some((t) => !PROOF_TYPES.includes(t))) throw new Error(`--type takes ${PROOF_TYPES.join(', ')} (comma separated)`);
  const pr = await prView(gh, p, 'headRefOid,baseRefName,state,url');
  if (pr.state !== 'OPEN') throw new Error(`${p.key} is ${pr.state}: proof is published for an open PR`);
  const head = String(pr.headRefOid).toLowerCase();
  const problems = [];
  const warnings = [];
  let covered = null; // the PR's changed files, when the checkout is at the head
  if (repoDir) {
    const local = String(git(['-C', repoDir, 'rev-parse', 'HEAD'])).trim().toLowerCase();
    if (local !== head) problems.push(`the checkout is at ${local.slice(0, 7)} but the PR head is ${head.slice(0, 7)}: push (and merge the default branch) first, then publish`);
    const changed = String(git(['-C', repoDir, 'diff', '--name-only', `${base || `origin/${pr.baseRefName}`}...HEAD`])).split('\n').filter(Boolean);
    if (local === head) covered = changed;
    const lacking = missingTypes(declared, classifyFiles(changed, repoInfo(runDir, p.name)));
    if (lacking.length) problems.push(`the changed files need ${lacking.join(' and ')} proof but --type is ${declared.join(',')}`);
  } else {
    warnings.push('changed files not checked: pass --repo <worktree> so the declared type is compared with the diff');
  }

  const reportAbs = path.resolve(cwd, reportFile);
  const reportDir = path.dirname(reportAbs);
  const given = attach.map((a) => path.resolve(cwd, a));
  // the Before and after section comes from proof capture, never from the developer's hand (human rules 2027-01-01)
  // An eval-only report has no captured test to replay: its evidence is the run counts in "## Eval runs".
  const reportText = fs.readFileSync(reportAbs, 'utf8').split(HEAD_PLACEHOLDER).join(head);
  const captured = declared.every((t) => t === 'eval')
    ? { text: reportText, attachments: [], errors: [], warnings: [] }
    : applyCapture({ text: reportText, head, runDir, p, reportDir, demoMarkers: cfg.demoMarkers });
  problems.push(...captured.errors);
  warnings.push(...(captured.warnings || []));
  const attachments = [...new Set([...given, ...captured.attachments])];
  problems.push(...validateAttachments(attachments));
  const sent = attachments.filter((a) => !validateAttachments([a]).length).slice(0, MAX_ATTACHMENTS);
  for (const a of given) {
    if (sent.includes(a) && IMAGE_EXT.includes(path.extname(a).toLowerCase()) && !captured.imageHashes?.has(sha256File(a))) {
      problems.push(`image ${a} is not a screenshot proof capture took for ${head.slice(0, 7)}: attach only captured screenshots, never a drawn or edited one`);
    }
  }
  const v = validateReport(captured.text, { types: declared, head, cfg, reportDir, attachments: sent });
  problems.push(...v.errors);
  warnings.push(...v.warnings);
  // an image the upload does not carry becomes a note, so the report never points at a local file or a remote link
  const missing = (dest) => !sent.includes(path.resolve(reportDir, dest));
  const text = imageRefs(captured.text).some((r) => missing(r.dest))
    ? replaceImages(captured.text, (alt, dest) => (missing(dest) ? `*[image not uploaded: ${alt} (${path.basename(dest)})]*` : `![${alt}](${dest})`))
    : captured.text;
  // the uploaded list names files relative to the run, not to this machine
  const listed = problems.map((m) => m.split(`${reportDir}${path.sep}`).join('').split(`${path.resolve(runDir)}${path.sep}`).join(''));
  const scrub = scrubText(withProblems(text, listed));
  const unsafe = attachments.map(unsafeAttachment).filter(Boolean);
  if (scrub.left.length) unsafe.push(`the report holds secret-looking values (${scrub.left.join(', ')}): remove them, proof uses test, fixture or local data only`);
  if (unsafe.length) throw new ProofError(unsafe);

  const f = files(runDir);
  const scratch = path.join(reportDir, `.${path.basename(reportAbs, '.md')}.${crypto.randomBytes(4).toString('hex')}.scrubbed.md`);
  const record = {
    name: cfg.artifactName, headSha: head, mode: 'artifact', types: declared, passed: v.counts.passed, failed: v.counts.failed,
    attachments: sent.length, scrubbed: scrub.changed, publishedAt: new Date(now()).toISOString(), ...(problems.length ? { problems } : {}),
    ...(covered ? { files: provenFiles(covered, captured.tests || [], repoInfo(runDir, p.name)) } : {}),
  };
  try {
    fs.writeFileSync(scratch, scrub.text);
    const publishArgs = ['pr-artifact', 'publish', pr.url, '--name', cfg.artifactName, '--body-file', scratch, '--commit', head, ...sent.flatMap((a) => ['--attach', a])];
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
    if (out === null) {
      const r = await fallback({ failure, cfg, p, record, scrub, head, attachments: sent, f, gh, reportDir, warnings, runDir });
      return { ...r, problems, ...(problems.length && r.mode ? { status: 'uploaded_with_problems' } : {}) };
    }
    const [status, number] = out.trim().split('\n')[0].split('\t');
    if (!/^(created|updated|restored|skipped)$/.test(status || '')) throw new Error(`gh pr-artifact publish returned an unexpected result: ${out.trim().slice(0, 200)}`);
    const check = await remoteStatus({ gh, repo: p.repo, number: p.number, head, name: cfg.artifactName });
    if (check.status !== 'present') throw new Error(`published, but the artifact list does not show ${cfg.artifactName} for ${head.slice(0, 7)} (${check.status})`);
    Object.assign(record, { artifactNumber: Number(number) || check.number || null });
    recordProof(runDir, p, record);
    return { pr: p.key, mode: 'artifact', status: problems.length ? 'uploaded_with_problems' : status, ...record, problems, warnings, degraded: false };
  } finally {
    fs.rmSync(scratch, { force: true });
  }
}

async function fallback({ failure, cfg, p, record, scrub, head, attachments, f, gh, reportDir, warnings, runDir }) {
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
  return { pr: p.key, status: 'commented', ...record, warnings: [...warnings, `artifacts unavailable (${why}): the report is a PR comment and the attachments stayed in ${kept}`], degraded: true };
}

/**
 * Proof state of one PR for its head: the artifact list plus, when artifacts are unavailable, the PR's comments.
 * Returns `{ pr, head, state, status, reason, rule?, headSha?, commitsSince?, clean?, problems? }` (`state`: ok, route,
 * wait or off, from `proofDecision`; `headSha` and `commitsSince` when the report of an earlier head is still valid;
 * `clean: false` with `problems` when this run uploaded that report with problems).
 */
export async function checkProof({ key, runDir = null, cfg = runDir ? proofConfigOfRun(runDir) : proofConfig(null), head = null, gh = runGh }) {
  const p = parsePrKey(key);
  if (!p) throw new Error(`not a PR key: ${key} (use owner/repo#n)`);
  const view = head ? { headRefOid: head, comments: null } : await prView(gh, p, 'headRefOid');
  const h = String(view.headRefOid).toLowerCase();
  if (!cfg.required) return { pr: p.key, head: h, ...proofDecision({ cfg, remote: null, head: h, comments: [] }), status: 'off' };
  const record = runDir ? recordOf(runDir, p.key, cfg.artifactName) : undefined;
  const listed = await remoteStatus({ gh, repo: p.repo, number: p.number, head: h, name: cfg.artifactName });
  const remote = await carryProof({ gh, repo: p.repo, head: h, remote: listed, record });
  const comments = remote.status === 'unavailable' ? (await prView(gh, p, 'comments')).comments : [];
  const problems = record?.headSha === (remote.headSha ?? h) ? record.problems : undefined;
  const decision = proofDecision({ cfg, remote: { ...remote, problems }, head: h, comments });
  return {
    pr: p.key, head: h, status: remote.status, ...(remote.kind ? { kind: remote.kind } : {}),
    ...(remote.headSha ? { headSha: remote.headSha, commitsSince: remote.commitsSince } : {}),
    ...decision, ...(decision.clean === false ? { problems } : {}),
  };
}

/** `checkProof` for every open PR of the run's tracker (the watcher's list). */
export async function checkRun({ runDir, cfg = proofConfigOfRun(runDir), gh = runGh }) {
  const tracker = readJsonIfExists(files(runDir).tracker);
  const prs = tracker && (tracker.prs && typeof tracker.prs === 'object' ? tracker.prs : tracker);
  const open = watchedPrs(tracker).filter((w) => !recordedState(prs[w.key]));
  const results = [];
  for (const w of open) results.push(await checkProof({ key: w.key, runDir, cfg, gh }));
  return results;
}
