// Deterministic PR digest for the continuous delivery flow: one verdict per open tracked PR, no LLM.
// MERGE  approved on the head, MERGEABLE, every check completed green, no open Sonar finding, no unanswered
//        review thread, every merge-order dependency merged, not a draft.
// ROUTE  a developer must act: failed check, conflict (dependencies merged), open Sonar finding, unanswered thread.
// WAIT   fix round running, checks running, approval missing, dependencies open, mergeability unknown, draft.
// Read-only: GET calls through gh with literal repo names, stderr ignored (no gh hints reach the model).
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readJsonIfExists } from './fsutil.mjs';

const KEY = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;
const ANSWER = /\b(Fixed in|Not changed|Moved to)\b/i;
const VIEW_FIELDS = 'state,headRefOid,mergeable,reviewDecision,isDraft,statusCheckRollup,comments,latestReviews';
const PENDING = new Set(['QUEUED', 'IN_PROGRESS', 'PENDING', 'EXPECTED', 'WAITING', 'REQUESTED']);
const GREEN = new Set(['SUCCESS', 'SKIPPED', 'NEUTRAL']);

export function runGhJson(args) {
  const out = execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20, timeout: 60000 });
  return JSON.parse(out);
}

/** Failed and pending checks of a statusCheckRollup, skipping ignored names. */
export function checksOf(rollup = [], ignored = new Set()) {
  const failed = [];
  const pending = [];
  let total = 0;
  for (const c of rollup || []) {
    const name = c.name || c.context || '';
    if (ignored.has(name)) continue;
    total += 1;
    const status = String(c.status || '').toUpperCase();
    const concl = String(c.conclusion || c.state || '').toUpperCase();
    if ((status && status !== 'COMPLETED') || PENDING.has(concl) || (!status && !concl)) { pending.push(name); continue; }
    if (!GREEN.has(concl)) failed.push(`${name}=${concl.toLowerCase()}`);
  }
  return { failed, pending, total };
}

/** Code-like tokens of a finding title: snake_case, camelCase, dotted names, UPPER words, numbers of 3+ digits. */
export const codeTokens = (s) => [...new Set(String(s).match(/\b(?:[a-z]\w*_\w+|[a-z]+[A-Z]\w*|\w+\.\w+|[A-Z]{2,}\w*|\d{3,})\b/g) || [])];

/** Findings of a review summary comment: `<summary>[mark] <b>Kind:</b> Title</summary>` entries without a check mark. */
export function findingsOf(body = '') {
  const out = [];
  for (const m of String(body).matchAll(/<summary>([^<]*)<b>([^<:]+):<\/b>\s*([^<·]+)/g)) {
    if (m[1].includes('✅')) continue;
    out.push({ kind: m[2].trim(), title: m[3].trim() });
  }
  return out;
}

/** Answered: a self comment has an answer word and the title verbatim, or every code token of the title. */
export function isAnswered(finding, selfBodies) {
  const toks = codeTokens(finding.title);
  const t = finding.title.toLowerCase();
  return selfBodies.some((b) => ANSWER.test(b) && (b.toLowerCase().includes(t) || (toks.length > 0 && toks.every((k) => b.includes(k)))));
}

/** Open findings of the latest Sonar "Code Review" issue comment. */
export function sonarOf(comments = [], selfBodies = []) {
  let latest = null;
  for (const c of comments) if (/sonar/i.test(c.author?.login || '') && /<b>Code Review<\/b>/.test(c.body || '')) latest = c;
  if (!latest) return { open: [], id: null };
  const id = String(latest.url || '').split('issuecomment-')[1] || latest.id || null;
  return { open: findingsOf(latest.body).filter((f) => !isAnswered(f, selfBodies)), id };
}

/** Root ids of review threads with no answer by self; a bot thread whose findings are answered elsewhere counts as answered. */
export function threadsOf(reviewComments = [], self, selfBodies = []) {
  const byRoot = new Map();
  for (const c of reviewComments) {
    const root = c.in_reply_to_id || c.id;
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(c);
  }
  const open = [];
  for (const [root, list] of byRoot) {
    list.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    if (list[0].user?.login === self) continue;
    if (list.slice(1).some((c) => c.user?.login === self && ANSWER.test(c.body || ''))) continue;
    const fs = findingsOf(list[0].body);
    if (fs.length && fs.every((f) => isAnswered(f, selfBodies))) continue;
    open.push(root);
  }
  return open;
}

/** True when an APPROVED review is on the head commit (GitHub keeps older approvals unless stale reviews are dismissed). */
export function approvedOnHead(pr) {
  const reviews = pr.latestReviews || [];
  if (reviews.some((r) => r.state === 'APPROVED' && r.commit?.oid)) return reviews.some((r) => r.state === 'APPROVED' && r.commit?.oid === pr.headRefOid);
  return pr.reviewDecision === 'APPROVED';
}

/** Verdict and reasons for one open PR. */
export function verdictOf({ pr, fixing, checks, sonar, threads, depsOpen }) {
  const why = [];
  let verdict;
  if (fixing) { verdict = 'WAIT'; why.push('fix round running'); }
  else if (pr.mergeable === 'CONFLICTING') { verdict = depsOpen.length ? 'WAIT' : 'ROUTE'; why.push(depsOpen.length ? `conflict, deps open ${depsOpen.join(',')}` : 'conflict'); }
  else if (checks.failed.length) { verdict = 'ROUTE'; why.push(`failed: ${checks.failed.join(',')}`); }
  else if (sonar.open.length) { verdict = 'ROUTE'; why.push(`sonar open ${sonar.open.length} (comment ${sonar.id}): ${sonar.open.map((f) => `${f.kind}: ${f.title.slice(0, 60)}`).join(' | ')}`); }
  else if (threads.length) { verdict = 'ROUTE'; why.push(`unanswered threads ${threads.join(',')}`); }
  else if (checks.pending.length) { verdict = 'WAIT'; why.push(`checks running ${checks.pending.length}/${checks.total}`); }
  else if (!checks.total) { verdict = 'WAIT'; why.push('no checks on head'); }
  else if (pr.mergeable !== 'MERGEABLE') { verdict = 'WAIT'; why.push(`mergeable ${pr.mergeable}`); }
  else if (!approvedOnHead(pr)) { verdict = 'WAIT'; why.push(pr.reviewDecision === 'APPROVED' ? 'approval is on an older commit, needs re-approval' : 'needs human approval'); }
  else if (depsOpen.length) { verdict = 'WAIT'; why.push(`deps ${depsOpen.join(',')}`); }
  else if (pr.isDraft) { verdict = 'WAIT'; why.push('draft'); }
  else verdict = 'MERGE';
  return { verdict, why: why.join('; ') };
}

/** At most one MERGE per repo, in merge order. */
export function nextMerges(rows, order = []) {
  const rank = (k) => { const i = order.indexOf(k); return i < 0 ? Infinity : i; };
  const seen = new Set();
  return rows.filter((r) => r.verdict === 'MERGE').sort((a, b) => rank(a.key) - rank(b.key) || a.key.localeCompare(b.key))
    .filter((r) => { const repo = r.key.split('#')[0]; if (seen.has(repo)) return false; seen.add(repo); return true; })
    .map((r) => r.key);
}

/**
 * Digest of every open tracked PR. `mergeOrder` is artifacts/merge-order.json:
 * { selfLogin, order: [prKey...], prs: { prKey: { dependsOn: [...], agent, hold? } } } (all optional).
 */
export function digest({ tracker, mergeOrder = {}, gh = runGhJson, ignoredChecks = [] }) {
  const prs = tracker?.prs || {};
  const ignored = new Set(ignoredChecks);
  const self = mergeOrder.selfLogin || gh(['api', 'user']).login;
  const mergedCache = new Map();
  const isMerged = (key) => {
    const t = prs[key];
    if (t && (t.state === 'merged' || t.mergedAt)) return true;
    const m = KEY.exec(key);
    if (!m) return false;
    if (!mergedCache.has(key)) mergedCache.set(key, gh(['pr', 'view', m[2], '--repo', m[1], '--json', 'state']).state === 'MERGED');
    return mergedCache.get(key);
  };
  const rows = [];
  for (const [key, t] of Object.entries(prs)) {
    const m = KEY.exec(key);
    if (!m || !t || String(t.state).toLowerCase() !== 'open') continue;
    const [, repo, n] = m;
    const meta = mergeOrder.prs?.[key] || {};
    const pr = gh(['pr', 'view', n, '--repo', repo, '--json', VIEW_FIELDS]);
    if (pr.state !== 'OPEN') { rows.push({ key, verdict: 'CLOSED', why: String(pr.state).toLowerCase(), head: '', agent: '' }); continue; }
    const rc = gh(['api', '--method', 'GET', '--paginate', '--slurp', `repos/${repo}/pulls/${n}/comments?per_page=100`]).flat();
    const selfBodies = [
      ...(pr.comments || []).filter((c) => c.author?.login === self).map((c) => c.body || ''),
      ...rc.filter((c) => c.user?.login === self).map((c) => c.body || ''),
    ];
    const v = verdictOf({
      pr, fixing: !!t.fixing, checks: checksOf(pr.statusCheckRollup, ignored), sonar: sonarOf(pr.comments, selfBodies),
      threads: threadsOf(rc, self, selfBodies), depsOpen: (meta.dependsOn || []).filter((d) => !isMerged(d)),
    });
    if (meta.hold && v.verdict !== 'MERGE') v.why = [v.why, `hold: ${meta.hold}`].filter(Boolean).join('; ');
    rows.push({ key, head: String(pr.headRefOid || '').slice(0, 7), ...v, agent: meta.agent || t.agentId || t.developer || '' });
  }
  const order = mergeOrder.order || [];
  const rank = (k) => { const i = order.indexOf(k); return i < 0 ? Infinity : i; };
  rows.sort((a, b) => a.verdict.localeCompare(b.verdict) || rank(a.key) - rank(b.key) || a.key.localeCompare(b.key));
  return { rows, nextMerge: nextMerges(rows, order) };
}

/** Plain-text digest: one line per PR, then NEXT_MERGE. */
export function formatDigest({ rows, nextMerge }) {
  const lines = rows.map((r) => [r.verdict.padEnd(6), r.key, r.head, r.why, r.verdict === 'ROUTE' && r.agent ? `-> ${r.agent}` : ''].filter(Boolean).join(' '));
  lines.push(`NEXT_MERGE ${nextMerge.join(' ') || '-'}`);
  return `${lines.join('\n')}\n`;
}

/** Digest of a run directory (artifacts/pr-tracker.json, optional artifacts/merge-order.json). */
export function digestRun(runDir, opts = {}) {
  const tracker = readJsonIfExists(path.join(runDir, 'artifacts', 'pr-tracker.json')) || { prs: {} };
  const mergeOrder = readJsonIfExists(path.join(runDir, 'artifacts', 'merge-order.json')) || {};
  return digest({ tracker, mergeOrder, ...opts });
}
