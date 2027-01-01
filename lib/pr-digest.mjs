// PR digest: one verdict per tracked PR from its snapshot (lib/pr-query.mjs), the run's tracker and merge-order file,
// and the org config's cicd.prWatch keys. Pure functions, no I/O: the watcher and the `pr-digest` command feed them.
// Verdicts: MERGE, ROUTE, RERUN, WAIT, CLOSED, MERGED; NEXT_MERGE lists at most one MERGE PR per repo in merge order.
// Sonar is read only from its GitHub check run (conclusion, annotations) and its bot's PR comment.
// Proof (ADR-033): a PR without a verification-report for its head is ROUTE to the developer, never MERGE; with
// proof.humanApproval.required, a report the human has not signed off for this head (the proof label) is WAIT.
import { approvalDecision, proofDecision } from './proof.mjs';
import { PR_LABEL } from './pr-label.mjs';

export const VERDICTS = Object.freeze(['MERGE', 'ROUTE', 'RERUN', 'WAIT', 'CLOSED', 'MERGED']);
export const ITEM_KINDS = Object.freeze(['check', 'annotation', 'thread', 'sonar', 'conflict', 'noChecks', 'proof']);
/** Infra reruns per head: attempt 1 and 2 are rerun, a failure on attempt 3 goes to the human. */
export const MAX_INFRA_ATTEMPT = 3;

export const PR_WATCH_DEFAULTS = Object.freeze({
  ignoredChecks: Object.freeze(['claude-review']),
  sonar: Object.freeze({ checkName: 'SonarCloud Code Analysis', botLogins: Object.freeze(['sonarqubecloud[bot]', 'sonarcloud[bot]']) }),
  reviewBots: Object.freeze([]),
  selfLogin: null,
  skipLabels: Object.freeze(['claude-pr-steward-watching']),
  intervalSec: 120,
  minRateRemaining: 100,
});

/** `cicd.prWatch` merged over the defaults (every key optional). */
export function prWatchConfig(prWatch = {}) {
  const p = prWatch && typeof prWatch === 'object' ? prWatch : {};
  return {
    ignoredChecks: p.ignoredChecks ?? PR_WATCH_DEFAULTS.ignoredChecks,
    sonar: { ...PR_WATCH_DEFAULTS.sonar, ...(p.sonar || {}) },
    reviewBots: p.reviewBots ?? PR_WATCH_DEFAULTS.reviewBots,
    selfLogin: p.selfLogin ?? PR_WATCH_DEFAULTS.selfLogin,
    skipLabels: p.skipLabels ?? PR_WATCH_DEFAULTS.skipLabels,
    intervalSec: p.intervalSec ?? PR_WATCH_DEFAULTS.intervalSec,
    minRateRemaining: p.minRateRemaining ?? PR_WATCH_DEFAULTS.minRateRemaining,
  };
}

/** Lowercased text without HTML tags, quotes, backticks or asterisks, whitespace collapsed: the form finding titles are compared in. */
export const plainText = (s) => String(s ?? '').toLowerCase().replace(/<[^>]*>/g, '').replace(/['"`*‘’“”]/g, '').replace(/\s+/g, ' ').trim();

/**
 * Where to answer one bot finding. A review bot lists its findings in a PR-level issue comment (`<summary>…<b>Kind:</b>
 * Title</summary>`), whose id the reply endpoint `pulls/<n>/comments/<id>/replies` rejects: it takes only a review
 * comment id. Returns `thread <id>` for the root inline review comment (no `in_reply_to_id`, not written by `selfLogin`)
 * whose body holds the finding title (compared with `plainText`), else `no thread, PR-level comment <issueCommentId>`.
 */
export function replyTarget(finding, reviewComments, { issueCommentId, selfLogin } = {}) {
  const title = plainText(finding?.title);
  const root = title
    ? (reviewComments || []).find((c) => !c.in_reply_to_id && !(selfLogin && sameLogin(c.user?.login, selfLogin)) && plainText(c.body).includes(title))
    : null;
  return root ? `thread ${root.id}` : `no thread, PR-level comment ${issueCommentId}`;
}

const ANSWER = /\b(Fixed in|Not changed|Moved to)\b/i;
const NOT_FIX_ANSWER = /\b(Not changed|Moved to)\b/i;
const PLAIN_ACRONYMS = new Set(['PR', 'PRs', 'API', 'UI', 'URL', 'ID', 'IDs', 'CI', 'DB', 'TS']);

/** Code tokens of a title (camelCase, snake_case, dotted names, acronyms, numbers of 3+ digits): an answer may name these instead of the whole title. */
export const codeTokens = (s) => [...new Set(String(s ?? '').match(/\b(?:[a-z]\w*_\w+|[a-z]+[A-Z]\w*|\w+\.\w+|[A-Z]{2,}\w*|\d{3,})\b/g) || [])].filter((t) => !PLAIN_ACRONYMS.has(t));

/** A finding counts as answered when one of the bodies has an answer word and the title verbatim (plainText) or every code token of it. */
export function isAnswered(title, bodies, answer = ANSWER) {
  const t = plainText(title);
  if (!t) return false;
  const toks = codeTokens(title);
  return bodies.some((b) => answer.test(b) && (plainText(b).includes(t) || (toks.length > 0 && toks.every((k) => String(b).includes(k)))));
}

const BOT_LOGIN = /\[bot\]$/i;
const bareLogin = (l) => String(l ?? '').replace(BOT_LOGIN, '').toLowerCase();
/** Two logins name the same account: case-insensitive, with or without the `[bot]` suffix GraphQL drops (`x` = `x[bot]`). */
export const sameLogin = (a, b) => Boolean(a) && Boolean(b) && bareLogin(a) === bareLogin(b);

/**
 * Whether one comment of a review thread is ours (the run's): by `selfLogin` when that is configured (the run's
 * account); otherwise a reply (not the root) by an account other than the root's author. A reply that answers with
 * `Fixed in`, `Not changed` or `Moved to` also counts (a run that shares the reviewer's account). A `[bot]` account's
 * comment (snapshot threads restore the suffix from GraphQL's Bot type) never counts unless it is `selfLogin`: a review
 * bot's follow-up that quotes the answer is not ours. Logins compare with `sameLogin`.
 */
export function isOurs(comment, root, selfLogin = null) {
  const author = comment?.author ?? null;
  if (selfLogin && sameLogin(author, selfLogin)) return true;
  if (!comment || comment.id === root.id || !author || BOT_LOGIN.test(author)) return false;
  return (!selfLogin && !sameLogin(author, root.author)) || ANSWER.test(String(comment.body ?? ''));
}

/** Action of an unresolved thread whose last comment is not ours: the agent reads it, then replies or resolves it. */
export const REPLY_OR_RESOLVE = 'reply_or_resolve';
/** Action of an unresolved thread whose last comment is ours: the reviewer answers (or resolves) next. */
export const WAIT = 'wait';

/**
 * Review threads of a PR (snapshot threads: `{ id, threadId, path, line, resolved, outdated, author, body, last }`),
 * the one rule for the digest, `pr-threads` and `resolve-thread`. Human rule (2026-12-29): a thread is done only when
 * it is resolved; every unresolved thread blocks, whatever its author, file or outdated state. Each unresolved
 * thread gets an `action`: `reply_or_resolve` when its LAST comment is not ours (`isOurs`): the agent reads it and
 * replies in the thread when a reply is expected, or resolves the thread when the reviewer accepted the change (only
 * the agent can tell which); `wait` when the last comment is ours: the reviewer answers next. Each entry: `{ id,
 * threadId, path, line, author, title, outdated, lastId, lastAuthor, lastText, action }` (`id` is the root
 * review-comment id the reply endpoint takes, `threadId` the GraphQL node id resolveReviewThread takes, `last*` the
 * newest comment). Returns `{ open, resolved, unresolved, replyOrResolve, wait }` (`replyOrResolve` and `wait` are
 * the two subsets of `unresolved`).
 */
export function threadStatus(threads, { selfLogin = null } = {}) {
  const unresolved = [];
  let resolved = 0;
  for (const t of (threads || []).filter((x) => x && x.id != null).sort((x, y) => x.id - y.id)) {
    if (t.resolved) { resolved++; continue; }
    const last = t.last?.id != null ? t.last : { id: t.id, author: t.author, body: t.body };
    unresolved.push({
      id: t.id, threadId: t.threadId ?? null, path: t.path ?? null, line: t.line ?? null, author: t.author ?? null,
      title: findingTitle(t.body), outdated: Boolean(t.outdated),
      lastId: last.id, lastAuthor: last.author ?? null, lastText: findingTitle(last.body).slice(0, 200),
      action: isOurs(last, t, selfLogin) ? WAIT : REPLY_OR_RESOLVE,
    });
  }
  return {
    open: unresolved.length, resolved, unresolved,
    replyOrResolve: unresolved.filter((u) => u.action === REPLY_OR_RESOLVE), wait: unresolved.filter((u) => u.action === WAIT),
  };
}

const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const DETAILS_TAG = /<\/?(?:details|summary|blockquote|br|hr|p)\b[^>]*>/gi;
/** A badge line such as CodeRabbit's `_⚠️ Potential issue_ | _🟠 Major_`: only italic segments and bars. */
const BADGE_LINE = /^(?:_[^_]+_\s*\|?\s*)+$/;
const RULE_LINE = /^(?:[-*_=]\s*){3,}$/;

/**
 * The finding title of a comment body: its first meaningful line. HTML comments (a bot's hidden marker such as
 * CodeRabbit's `<!-- coderabbit-ai-generated:v1 -->`, also multi-line), `<details>`/`<summary>` tags, horizontal
 * rules, badge lines (`_⚠️ Potential issue_ | _🟠 Major_`) and the leading markdown of the line (heading, quote and
 * list markers) are dropped first, then a leading bold `Kind:` label
 * (`**Bug:**`, `<b>Bug:</b>`). A body with nothing meaningful gives ''. `pr-threads` titles and last texts use it.
 */
export function findingTitle(body) {
  const lines = String(body ?? '').replace(HTML_COMMENT, '\n').replace(DETAILS_TAG, '\n').split('\n').map((l) => l.trim());
  const line = lines.find((l) => l && !RULE_LINE.test(l) && !BADGE_LINE.test(l) && !/^```/.test(l)) ?? '';
  const plain = line.replace(/^(?:>\s*|#{1,6}\s+|[-*+]\s+)+/, '');
  return plain.replace(/^\s*(?:\S+\s+)?(?:\*\*|<b>)\s*[^*<:]{1,30}:\s*(?:\*\*|<\/b>)\s*/i, '').trim();
}

/** Open findings of a review bot's summary comment: its `<summary>…<b>Kind:</b> Title</summary>` entries without a check mark. */
export function summaryFindings(body) {
  const out = [];
  for (const m of String(body ?? '').matchAll(/<summary>([^<]*)<b>([^<:]+):<\/b>\s*([^<·]+)/g)) {
    if (m[1].includes('✅')) continue;
    out.push({ kind: m[2].trim(), title: m[3].trim() });
  }
  return out;
}

/** Quality gate and counts from the Sonar bot's PR comment. */
export function sonarComment(body) {
  const b = String(body ?? '');
  const num = (re) => { const m = re.exec(b); return m ? Number(m[1]) : null; };
  const gate = /quality gate (passed|failed)/i.exec(b)?.[1]?.toLowerCase() ?? null;
  return {
    gate,
    newIssues: num(/(\d+)\s+new issues?/i),
    hotspots: num(/(\d+)\s+security hotspots?/i),
    coverage: num(/([\d.]+)%\s+coverage on new code/i),
    duplication: num(/([\d.]+)%\s+duplication on new code/i),
  };
}

const SETUP_STEP = /^(set up job|setup\b|set up\b|use node|run actions\/(checkout|setup-|cache)|actions\/(checkout|setup-|cache)|checkout|initialize containers|start (containers?|services?)|docker (pull|login)|log ?in to|cache\b|restore cache|install( dependencies)?\b|npm (ci|install)|pnpm (i|install)\b|yarn( install)?$|bun install|pip install|configure|authenticate|wait for)/i;
const AFTER_STEP = /^(post |complete job)/i;
const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'ERROR']);
const GREEN = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

/**
 * Infra or test failure, from the failing step: an environment step (checkout, toolchain setup, cache, registry or
 * package install, starting a service) failed and the real check steps were skipped means `infra` (no test ran).
 * Any other failure, or a failed check without steps, is `test`. Returns `{ type, step }`.
 */
export function classifyFailure(check) {
  const steps = (check.steps || []).filter((s) => !AFTER_STEP.test(s.name));
  if (!steps.length) return { type: check.conclusion === 'STARTUP_FAILURE' ? 'infra' : 'test', step: null };
  const failed = steps.find((s) => FAILED.has(String(s.conclusion ?? '').toUpperCase()));
  const real = steps.filter((s) => !SETUP_STEP.test(s.name));
  const realRan = real.some((s) => !['SKIPPED', ''].includes(String(s.conclusion ?? '').toUpperCase()));
  if (failed && SETUP_STEP.test(failed.name) && !realRan) return { type: 'infra', step: failed.name };
  return { type: 'test', step: failed?.name ?? null };
}

const globRe = (g) => new RegExp(`^${String(g).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i');
/** The check matches an `ignoredChecks` entry (case-insensitive, `*` wildcard) by its name, workflow or `workflow / name`. */
export function isIgnored(check, ignored) {
  const names = [check.name, check.workflow, check.workflow ? `${check.workflow} / ${check.name}` : null].filter(Boolean);
  return (ignored || []).some((g) => names.some((n) => globRe(g).test(n)));
}

const isBot = (login, cfg) => Boolean(login) && (/\[bot\]$/i.test(login) || cfg.reviewBots.some((b) => b.login === login) || cfg.sonar.botLogins.includes(login));
const item = (kind, f = {}) => ({ kind, id: f.id ?? null, path: f.path ?? null, line: f.line ?? null, title: f.title ?? '', rule: f.rule ?? null, ...f.extra });
const failedName = (c) => (c.workflow ? `${c.workflow} / ${c.name}` : c.name);

/** Check-run ids of a snapshot's infra failures whose run attempt is not cached yet (one REST read each). */
export function attemptLookups(snapshot, cfg, cached = {}) {
  return failedChecks(snapshot, cfg)
    .filter((c) => c.kind === 'run' && c.runId && classifyFailure(c).type === 'infra' && cached[c.id] === undefined)
    .map((c) => ({ checkRunId: c.id, runId: c.runId }));
}

function failedChecks(snapshot, cfg) {
  return (snapshot.checks || []).filter((c) => c.name !== cfg.sonar.checkName && !isIgnored(c, cfg.ignoredChecks) && c.status === 'COMPLETED' && !GREEN.has(String(c.conclusion ?? '').toUpperCase()));
}

/** Sonar is expected on this PR: its check name is set and it reported on this repo before (check run or bot comment). */
export function sonarSeen(snapshot, cfg) {
  if (!cfg.sonar.checkName) return false;
  return (snapshot.checks || []).some((c) => c.name === cfg.sonar.checkName) || (snapshot.comments || []).some((c) => cfg.sonar.botLogins.includes(c.author));
}

/**
 * Unresolved review threads (`threadStatus`): the `reply_or_resolve` ones as items (they route to the developer), plus
 * the counts; `wait` threads are no item (nothing to do but wait) yet still keep the PR from MERGE.
 */
function threadItems(snap, self) {
  const st = threadStatus(snap.threads, { selfLogin: self });
  const items = st.replyOrResolve.map((u) => item('thread', { id: u.id, path: u.path, line: u.line, title: u.title, extra: { replyTo: `thread ${u.id}`, threadId: u.threadId, action: u.action, lastId: u.lastId, lastAuthor: u.lastAuthor, outdated: u.outdated } }));
  return { items, counts: { unresolved: st.open, replyOrResolve: st.replyOrResolve.length, wait: st.wait.length } };
}

function botFindingItems(snap, cfg, self, selfBodies) {
  const items = [];
  const roots = (snap.threads || []).map((t) => ({ id: t.id, body: t.body, user: { login: t.author }, in_reply_to_id: null }));
  for (const bot of cfg.reviewBots) {
    const summary = [...(snap.comments || [])].reverse().find((c) => c.author === bot.login && (!bot.summaryMarker || String(c.body).includes(bot.summaryMarker)));
    if (!summary) continue;
    for (const f of summaryFindings(summary.body)) {
      const target = replyTarget(f, roots, { issueCommentId: summary.id, selfLogin: self });
      if (target.startsWith('thread ')) continue; // the inline thread carries it and is listed (or answered) as a thread
      if (isAnswered(f.title, selfBodies)) continue;
      items.push(item('thread', { id: null, title: f.title, rule: f.kind, extra: { replyTo: target } }));
    }
  }
  return items;
}

function sonarState(snap, cfg, selfBodies, expected) {
  const check = (snap.checks || []).find((c) => c.name === cfg.sonar.checkName);
  const botComment = [...(snap.comments || [])].reverse().find((c) => cfg.sonar.botLogins.includes(c.author));
  const counts = botComment ? sonarComment(botComment.body) : null;
  const used = Boolean(check) || Boolean(expected);
  if (!check || check.status !== 'COMPLETED') return { reported: !used, items: [], counts, used };
  const items = check.annotations
    .map((a) => item('sonar', { id: check.id, path: a.path, line: a.line, title: a.message || a.title || '', rule: a.title && a.title !== a.message ? a.title : null }))
    .filter((i) => !isAnswered(i.title, selfBodies, NOT_FIX_ANSWER));
  const failed = !GREEN.has(String(check.conclusion ?? '').toUpperCase());
  if (failed && !check.annotations.length) items.push(item('sonar', { id: check.id, title: 'sonar quality gate failed', rule: 'quality-gate' }));
  return { reported: true, items, counts, used: true, failed };
}

const countsText = (c) => {
  if (!c) return '';
  const parts = [c.newIssues != null && `${c.newIssues} new issues`, c.hotspots != null && `${c.hotspots} security hotspots`, c.coverage != null && `${c.coverage}% coverage on new code`, c.duplication != null && `${c.duplication}% duplication on new code`].filter(Boolean);
  return parts.length ? ` (${parts.join(', ')})` : '';
};

function approval(snap, requireOnHead, self) {
  if (snap.reviewDecision !== 'APPROVED') return { ok: false, why: snap.reviewDecision === 'CHANGES_REQUESTED' ? 'changes requested' : 'no approval' };
  if (!requireOnHead) return { ok: true };
  const human = (r) => r.state === 'APPROVED' && r.author && !/\[bot\]$/i.test(r.author) && r.author !== self;
  if ((snap.reviews || []).some((r) => human(r) && r.commit === snap.head)) return { ok: true };
  const old = (snap.reviews || []).find(human);
  return { ok: false, why: old ? `approval is on ${String(old.commit).slice(0, 7)}, needs re-approval` : 'no approval' };
}

/**
 * The digest entry of one PR. `ctx`: `{ tracker, order, depsMerged(key) → bool, attempts: {checkRunId: attempt},
 * noChecksDue, sonarExpected, requireApprovalOnHead, proof: { cfg (proofConfig), remote (remoteStatus of the head) } }`. Returns `{ key, head, verdict, reasons, complete, waitingFor, items, agent }`,
 * plus `proofApproval: { label, reason }` while the proof waits for the human's sign-off (`approvalDecision`).
 */
export function digestPr(key, snap, cfg, ctx = {}) {
  const head = snap.head ? snap.head.slice(0, 7) : null;
  const meta = ctx.order?.prs?.[key] || {};
  const agent = meta.agent ?? ctx.tracker?.developer ?? null;
  const base = { key, head, complete: true, waitingFor: [], items: [], agent };
  if (snap.state === 'MERGED') return { ...base, verdict: 'MERGED', reasons: ['merged'] };
  if (snap.state === 'CLOSED') return { ...base, verdict: 'CLOSED', reasons: ['closed without merge'] };
  // an open PR without the brief2app label (opened before the rule, ADR-039): the orchestrator adds it (a LABEL line); it never changes the verdict
  if (Array.isArray(snap.labels) && !snap.labels.includes(PR_LABEL)) base.missingLabel = true;
  const skip = (snap.labels || []).find((l) => cfg.skipLabels.includes(l));
  if (skip) return { ...base, verdict: 'WAIT', reasons: [`external fixer: ${skip}`] };
  if (ctx.tracker?.fixing) return { ...base, verdict: 'WAIT', reasons: ['fix round running'] };

  const self = cfg.selfLogin ?? ctx.order?.selfLogin ?? null;
  const selfBodies = [...(snap.comments || []).filter((c) => (self ? sameLogin(c.author, self) : !isBot(c.author, cfg))).map((c) => c.body),
    ...(snap.threads || []).map((t) => t.last || {}).filter((l) => (self ? sameLogin(l.author, self) : !isBot(l.author, cfg))).map((l) => l.body)];
  const deps = (meta.dependsOn || []).filter((d) => !ctx.depsMerged?.(d));
  const reasons = [];
  const items = [];
  const blockers = [];
  const reruns = [];
  const infraFix = [];
  let humanInfra = null;
  let humanProof = null;

  if (snap.mergeable === 'CONFLICTING' || snap.mergeStateStatus === 'DIRTY') {
    blockers.push(item('conflict', { title: deps.length ? 'conflicts with the default branch (deps open: conflicts only)' : 'conflicts with the default branch' }));
  }
  const checks = snap.checks || [];
  if (!checks.length && ctx.noChecksDue) blockers.push(item('noChecks', { title: 'CI did not start' }));

  const failedTests = [];
  for (const c of failedChecks(snap, cfg)) {
    const { type, step } = classifyFailure(c);
    if (type === 'infra') {
      const attempt = ctx.attempts?.[c.id] ?? 1;
      infraFix.push(item('check', { id: c.id, title: `root-cause fix: ${failedName(c)} failed in setup step ${step ?? c.conclusion}`, rule: 'infra-fix', extra: { runId: c.runId, step } }));
      if (attempt >= MAX_INFRA_ATTEMPT) humanInfra = `infra flake, rerun twice: for the human (${failedName(c)} failed in ${step})`;
      else reruns.push(item('check', { id: c.id, title: `infra flake: ${failedName(c)} failed in ${step}`, rule: 'rerun', extra: { runId: c.runId, step, attempt } }));
      continue;
    }
    failedTests.push(failedName(c));
    items.push(item('check', { id: c.id, title: step ? `${failedName(c)} failed in ${step}` : `${failedName(c)} ${String(c.conclusion).toLowerCase()}`, rule: 'root-cause-fix', extra: c.runId ? { runId: c.runId, step } : { step } }));
    for (const a of c.annotations || []) {
      if (a.level !== 'FAILURE' || /^process completed with exit code \d+\.?$/i.test(a.message)) continue;
      items.push(item('annotation', { id: c.id, path: a.path, line: a.line, title: a.message, rule: a.title }));
    }
  }

  const sonar = sonarState(snap, cfg, selfBodies, ctx.sonarExpected ?? sonarSeen(snap, cfg));
  items.push(...sonar.items);
  const { items: threads, counts: threadCounts } = threadItems(snap, self);
  const botFindings = botFindingItems(snap, cfg, self, selfBodies);
  items.push(...threads, ...botFindings);
  const changes = (snap.reviews || []).filter((r) => r.state === 'CHANGES_REQUESTED' && r.commit === snap.head);
  for (const r of changes) items.push(item('thread', { id: r.id, title: `changes requested by ${r.author}`, rule: 'changes-requested', extra: { replyTo: `review ${r.id}: answer with a PR comment` } }));

  const proof = proofDecision({ cfg: ctx.proof?.cfg, remote: ctx.proof?.remote, head: snap.head, comments: snap.comments });
  if (proof.state === 'route') {
    items.push(item('proof', { title: proof.reason, rule: proof.rule }));
    reasons.push(`proof: ${proof.rule === 'proof-stale' ? 'stale for this head' : proof.rule === 'proof-comment' ? 'artifacts unavailable, comment needed' : 'missing for this head'}`);
  } else if (proof.state === 'wait') humanProof = proof.reason;
  const signOff = approvalDecision({ cfg: ctx.proof?.cfg, proof, snap, remote: ctx.proof?.remote, selfLogin: self });
  if (signOff.state === 'wait') base.proofApproval = { label: signOff.label, reason: signOff.reason };

  // Ignored checks never block a merge, but a fix round waits for them: they are often review bots that post findings.
  const pending = checks.filter((c) => c.status !== 'COMPLETED' && c.name !== cfg.sonar.checkName);
  const pendingCore = pending.filter((c) => !isIgnored(c, cfg.ignoredChecks));
  const waitingFor = [];
  if (pendingCore.length) waitingFor.push('checks');
  if (!sonar.reported) waitingFor.push('sonar');
  if (pending.length > pendingCore.length) waitingFor.push('ignored checks');
  const complete = waitingFor.length === 0 && snap.complete !== false;
  const mergeReady = !pendingCore.length && sonar.reported && snap.complete !== false;
  const all = [...blockers, ...items, ...reruns, ...infraFix];
  const out = (verdict, why) => ({ ...base, verdict, reasons: why, complete, waitingFor, items: all, threads: threadCounts });

  if (blockers.some((b) => b.kind === 'conflict')) reasons.push(deps.length ? 'conflict (deps open: conflicts only)' : 'conflict');
  if (blockers.some((b) => b.kind === 'noChecks')) reasons.push('CI did not start');
  if (failedTests.length) reasons.push(`failed: ${failedTests.join(', ')} (root-cause fix)`);
  if (sonar.items.length) reasons.push(sonar.failed && !sonar.items.some((i) => i.rule !== 'quality-gate') ? `sonar quality gate failed${countsText(sonar.counts)}` : `sonar: ${sonar.items.length} new issues`);
  if (threads.length) reasons.push(`threads: ${threads.length} unanswered`);
  if (botFindings.length) reasons.push(`bot findings: ${botFindings.length} open`);
  if (changes.length) reasons.push('changes requested on this head');
  if (infraFix.length) reasons.push(`infra root-cause fix: ${infraFix.length}`);

  if (blockers.length) return out('ROUTE', reasons);
  if (items.length && complete) return out('ROUTE', reasons);
  if (reruns.length) return out('RERUN', reruns.map((r) => `${r.title}, attempt ${r.attempt}`));
  if (humanInfra) return out('WAIT', [humanInfra]);
  if (humanProof) return out('WAIT', [humanProof]);
  if (items.length) return out('WAIT', [`findings so far: ${items.length}`, ...waitingFor.map((w) => `waiting for ${w}`)]);
  if (!checks.length) return out('WAIT', ['CI not started yet']);
  if (!mergeReady) return out('WAIT', snap.complete === false ? ['snapshot incomplete'] : waitingFor.filter((w) => w !== 'ignored checks').map((w) => (w === 'sonar' ? 'sonar not reported on this head' : 'checks running')));
  if (!snap.mergeable || snap.mergeable === 'UNKNOWN') return out('WAIT', ['mergeability unknown']);
  if (snap.mergeable !== 'MERGEABLE') return out('WAIT', [`mergeable ${snap.mergeable}`]);
  if (snap.isDraft) return out('WAIT', ['draft']);
  if (threadCounts.wait) return out('WAIT', [`threads: ${threadCounts.wait} unresolved, waiting for the reviewer`]);
  const appr = approval(snap, ctx.requireApprovalOnHead, self);
  if (!appr.ok) return out('WAIT', [appr.why]);
  if (signOff.state === 'wait') return out('WAIT', [signOff.reason]);
  if (deps.length) return out('WAIT', [`deps open: ${deps.join(', ')}`]);
  if (meta.hold) return out('WAIT', [`hold: ${meta.hold}`]);
  const green = checks.filter((c) => !isIgnored(c, cfg.ignoredChecks)).length;
  return out('MERGE', ['approved', `checks: ${green}/${green} green`, sonar.used ? 'sonar: quality gate passed, 0 new issues' : 'sonar: not used', `deps merged: ${(meta.dependsOn || []).join(', ') || 'none'}`, ...(proof.state === 'ok' ? [proof.reason] : []), ...(signOff.state === 'ok' ? [signOff.reason] : [])]);
}

const RANK = Object.fromEntries(VERDICTS.map((v, i) => [v, i]));

/**
 * The whole digest: entries sorted by verdict, `ROUTE` in pick order (dependency just merged, approved, unapproved),
 * then merge order; `nextMerge` holds at most one MERGE PR per repo, in merge order.
 */
export function buildDigest(entries, { order = {}, snapshots = {}, depsMerged = () => false, generatedAt, warnings = [] } = {}) {
  const list = Array.isArray(order.order) ? order.order : [];
  const rank = (k) => { const i = list.indexOf(k); return i < 0 ? list.length : i; };
  const pick = (e) => {
    const deps = order.prs?.[e.key]?.dependsOn || [];
    if (deps.length && deps.every((d) => depsMerged(d))) return 0;
    return snapshots[e.key]?.reviewDecision === 'APPROVED' ? 1 : 2;
  };
  const prs = [...entries].sort((a, b) => RANK[a.verdict] - RANK[b.verdict]
    || (a.verdict === 'ROUTE' ? pick(a) - pick(b) : 0)
    || rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
  const seen = new Set();
  const nextMerge = prs.filter((e) => e.verdict === 'MERGE').sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key))
    .filter((e) => { const repo = e.key.split('#')[0]; if (seen.has(repo)) return false; seen.add(repo); return true; })
    .map((e) => e.key);
  return { generatedAt, prs, nextMerge, ...(warnings.length ? { warnings } : {}) };
}

const where = (i) => (i.path ? `${i.path}${i.line ? `:${i.line}` : ''}` : '-');

/**
 * The digest as plain lines: one per PR (`<VERDICT> <key> <head> <reasons>`), one per item (`<kind> <key> ...`), `LABEL
 * <key> missing brief2app` for an open PR without the label, `HUMAN <key> <reason>` for a proof the human has not
 * signed off for the head, then `NEXT_MERGE` and one `WARN` line per warning.
 */
export function digestLines(digest) {
  const lines = [];
  for (const e of digest.prs) {
    lines.push(`${e.verdict} ${e.key} ${e.head ?? '-'} ${e.reasons.join('; ')}${e.verdict === 'ROUTE' && e.agent ? ` -> ${e.agent}` : ''}`);
    for (const i of e.items) {
      const last = i.lastId != null && i.lastId !== i.id ? `last=${i.lastId} by ${i.lastAuthor ?? '-'}` : null;
      const extra = [i.rule && `rule=${i.rule}`, i.runId && `run=${i.runId}`, i.attempt && `attempt=${i.attempt}`, i.replyTo && `reply=${i.replyTo}`, last, i.outdated && 'outdated'].filter(Boolean).join(' ');
      lines.push(`${i.kind} ${e.key} ${i.id ?? '-'} ${where(i)} "${i.title}"${extra ? ` ${extra}` : ''}`);
    }
    if (e.missingLabel) lines.push(`LABEL ${e.key} missing ${PR_LABEL}`);
    if (e.proofApproval) lines.push(`HUMAN ${e.key} ${e.proofApproval.reason}`);
    if (e.threads?.unresolved) lines.push(`threads ${e.key} unresolved=${e.threads.unresolved} reply-or-resolve=${e.threads.replyOrResolve} wait=${e.threads.wait}`);
  }
  lines.push(`NEXT_MERGE ${digest.nextMerge.join(' ') || '-'}`);
  for (const w of digest.warnings ?? []) lines.push(`WARN ${w}`);
  return lines;
}
