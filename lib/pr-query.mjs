// One read-only GraphQL query per PR for the PR watcher and digest, and the normalizer that turns its answer into a
// snapshot: plain data, sorted, so equal GitHub states hash equally. Queries only (never a mutation), GitHub only.
import { sha256 } from './fsutil.mjs';

const THREAD = `isResolved isOutdated path line
  root: comments(first: 1) { totalCount nodes { databaseId author { login } body } }
  last: comments(last: 20) { nodes { databaseId author { login } body } }`;

const CONTEXT = `__typename
  ... on CheckRun {
    name status conclusion databaseId startedAt title
    checkSuite { workflowRun { databaseId workflow { name } } }
    steps(first: 50) { nodes { name status conclusion } }
    annotations(first: 50) { nodes { path location { start { line } } message title annotationLevel } }
  }
  ... on StatusContext { context state }`;

const RATE = 'rateLimit { cost remaining resetAt }';
const VARS = '$owner: String!, $name: String!, $number: Int!';

/** The PR snapshot query: state, reviews, threads, the last 50 issue comments and the head's checks with steps and annotations. */
export const PR_QUERY = `query PrSnapshot(${VARS}) {
  ${RATE}
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state isDraft headRefOid mergeable mergeStateStatus reviewDecision mergedAt closedAt
      labels(first: 20) { nodes { name } }
      latestReviews(first: 20) { nodes { databaseId state author { login } commit { oid } } }
      reviewThreads(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${THREAD} } }
      comments(last: 50) { nodes { databaseId author { login } body } }
      commits(last: 1) { nodes { commit { oid statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${CONTEXT} } } } } } }
    }
  }
}`;

/** Follow-up page of review threads, only when a PR has more than 100. */
export const THREADS_PAGE_QUERY = `query PrThreads(${VARS}, $after: String!) {
  ${RATE}
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${THREAD} } } } }
}`;

/** Follow-up page of the head's checks, only when it has more than 100. */
export const CHECKS_PAGE_QUERY = `query PrChecks(${VARS}, $after: String!) {
  ${RATE}
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${CONTEXT} } } } } } } } }
}`;

export const QUERIES = Object.freeze([PR_QUERY, THREADS_PAGE_QUERY, CHECKS_PAGE_QUERY]);
export const MAX_PAGES = 10;
const BODY_MAX = 16000;

const firstLine = (s) => String(s ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
const clip = (s, n = BODY_MAX) => String(s ?? '').slice(0, n);
const login = (a) => a?.login ?? null;
const nodes = (c) => (Array.isArray(c?.nodes) ? c.nodes.filter(Boolean) : []);
const byNum = (a, b) => (a ?? 0) - (b ?? 0);

/** `gh api graphql` arguments for one query (repo split into owner and name; the number sent as an integer). */
export function graphqlArgs(query, { repo, number }, after) {
  const [owner, name] = repo.split('/');
  const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
  if (after) args.push('-f', `after=${after}`);
  return args;
}

const ANSWER = /\b(Fixed in|Not changed|Moved to)\b/i;

/**
 * One review thread: its root, its last comment and its replies (the last 20 comments of the thread, as `{id, author,
 * answer}` where `answer` says the body answers with `Fixed in`, `Not changed` or `Moved to`; bodies are not kept).
 * The inner connection's size does not change the query's rate-limit cost, which counts the threads.
 */
function normalizeThread(t) {
  const root = nodes(t.root)[0] || {};
  const tail = nodes(t.last);
  const last = tail.at(-1) || root;
  return {
    id: root.databaseId ?? null,
    path: t.path ?? null,
    line: t.line ?? null,
    resolved: Boolean(t.isResolved),
    outdated: Boolean(t.isOutdated),
    count: t.root?.totalCount ?? 1,
    author: login(root.author),
    body: clip(root.body, 1000),
    last: { id: last.databaseId ?? null, author: login(last.author), body: clip(last.body, 1000) },
    replies: tail.filter((c) => c.databaseId != null && c.databaseId !== root.databaseId)
      .map((c) => ({ id: c.databaseId, author: login(c.author), answer: ANSWER.test(String(c.body ?? '')) })),
  };
}

function normalizeContext(c) {
  if (c.__typename === 'StatusContext') {
    const state = String(c.state ?? '').toUpperCase();
    return { kind: 'status', name: c.context ?? '', workflow: null, id: null, runId: null, status: ['PENDING', 'EXPECTED', ''].includes(state) ? 'PENDING' : 'COMPLETED', conclusion: state || null, startedAt: null, title: null, steps: [], annotations: [] };
  }
  return {
    kind: 'run',
    name: c.name ?? '',
    workflow: c.checkSuite?.workflowRun?.workflow?.name ?? null,
    id: c.databaseId ?? null,
    runId: c.checkSuite?.workflowRun?.databaseId ?? null,
    status: String(c.status ?? '').toUpperCase() || null,
    conclusion: c.conclusion ? String(c.conclusion).toUpperCase() : null,
    startedAt: c.startedAt ?? null,
    title: c.title ?? null,
    steps: nodes(c.steps).map((s) => ({ name: s.name ?? '', status: s.status ?? null, conclusion: s.conclusion ?? null })),
    annotations: nodes(c.annotations)
      .map((a) => ({ path: a.path ?? null, line: a.location?.start?.line ?? null, level: a.annotationLevel ?? null, title: firstLine(a.title) || null, message: firstLine(a.message) }))
      .sort((a, b) => String(a.path).localeCompare(String(b.path)) || byNum(a.line, b.line) || a.message.localeCompare(b.message)),
  };
}

/**
 * A rerun leaves the older check run of the same job in the rollup: keep only the newest per workflow and name
 * (by start time, then id), so a superseded failure no longer counts. Sorted by name for an order-free hash.
 */
export function latestChecks(checks) {
  const latest = new Map();
  for (const c of checks) {
    const k = `${c.workflow ?? ''}/${c.name}`;
    const prev = latest.get(k);
    const newer = !prev || String(c.startedAt ?? '') > String(prev.startedAt ?? '') || (String(c.startedAt ?? '') === String(prev.startedAt ?? '') && (c.id ?? 0) > (prev.id ?? 0));
    if (newer) latest.set(k, c);
  }
  return [...latest.values()].sort((a, b) => `${a.workflow ?? ''}/${a.name}`.localeCompare(`${b.workflow ?? ''}/${b.name}`) || byNum(a.id, b.id));
}

/** Snapshot of one PR from the query's `data` (plus follow-up pages already merged into `threads`/`contexts`). */
export function normalizeSnapshot(pr, { threads = nodes(pr?.reviewThreads), contexts, complete = true } = {}) {
  if (!pr) throw new Error('pull request not found');
  const commit = nodes(pr.commits)[0]?.commit;
  const ctx = contexts ?? nodes(commit?.statusCheckRollup?.contexts);
  return {
    state: pr.state ?? null,
    isDraft: Boolean(pr.isDraft),
    head: pr.headRefOid ?? null,
    mergeable: pr.mergeable ?? null,
    mergeStateStatus: pr.mergeStateStatus ?? null,
    reviewDecision: pr.reviewDecision ?? null,
    mergedAt: pr.mergedAt ?? null,
    closedAt: pr.closedAt ?? null,
    labels: nodes(pr.labels).map((l) => l.name).sort(),
    reviews: nodes(pr.latestReviews).map((r) => ({ id: r.databaseId ?? null, author: login(r.author), state: r.state ?? null, commit: r.commit?.oid ?? null })).sort((a, b) => byNum(a.id, b.id)),
    threads: threads.map(normalizeThread).sort((a, b) => byNum(a.id, b.id)),
    comments: nodes(pr.comments).map((c) => ({ id: c.databaseId ?? null, author: login(c.author), body: clip(c.body) })).sort((a, b) => byNum(a.id, b.id)),
    checks: latestChecks(ctx.map(normalizeContext)),
    complete,
  };
}

/** sha256 of a snapshot: the per-PR state hash. The normalizer sorts every list, so check order never matters. */
export const snapshotHash = (snapshot) => sha256(JSON.stringify(snapshot));

const parse = (text) => {
  const res = JSON.parse(text);
  if (res.errors?.length && !res.data) throw new Error(`graphql: ${res.errors.map((e) => e.message).join('; ')}`);
  return res.data;
};

/**
 * Read one PR: one `gh api graphql` call, plus follow-up pages only when it has more than 100 threads or checks
 * (at most MAX_PAGES each; beyond that the snapshot is marked incomplete). Returns `{ snapshot, hash, rate, calls }`.
 */
export async function fetchSnapshot(pr, gh) {
  let calls = 1;
  const data = parse(await gh(graphqlArgs(PR_QUERY, pr)));
  const node = data?.repository?.pullRequest;
  if (!node) throw new Error(`${pr.repo}#${pr.number}: pull request not found`);
  let rate = data.rateLimit ?? null;
  let complete = true;
  const follow = async (query, first, pick) => {
    const all = [...nodes(first)];
    let info = first?.pageInfo;
    for (let page = 0; info?.hasNextPage && info.endCursor; page += 1) {
      if (page >= MAX_PAGES) { complete = false; break; }
      calls += 1;
      const more = parse(await gh(graphqlArgs(query, pr, info.endCursor)));
      rate = more?.rateLimit ?? rate;
      const conn = pick(more?.repository?.pullRequest);
      all.push(...nodes(conn));
      info = conn?.pageInfo;
    }
    return all;
  };
  const threads = await follow(THREADS_PAGE_QUERY, node.reviewThreads, (p) => p?.reviewThreads);
  const rollup = (p) => nodes(p?.commits)[0]?.commit?.statusCheckRollup?.contexts;
  const contexts = await follow(CHECKS_PAGE_QUERY, rollup(node), rollup);
  const snapshot = normalizeSnapshot(node, { threads, contexts, complete });
  return { snapshot, hash: snapshotHash(snapshot), rate, calls };
}
