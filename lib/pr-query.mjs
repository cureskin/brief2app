// One read-only GraphQL query per PR for the PR watcher and digest, and the normalizer that turns its answer into a
// snapshot: plain data, sorted, so equal GitHub states hash equally. Queries only (never a mutation), GitHub only.
import { sha256 } from './fsutil.mjs';

const THREAD = `id isResolved isOutdated path line originalLine
  root: comments(first: 1) { totalCount nodes { databaseId author { __typename login } body } }
  last: comments(last: 1) { nodes { databaseId author { __typename login } body } }`;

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

/**
 * The PR snapshot query: state, labels and the last 50 `labeled` events (the proof sign-off label's time, ADR-033),
 * reviews, threads, the last 50 issue comments and the head commit's time and checks with steps and annotations.
 */
export const PR_QUERY = `query PrSnapshot(${VARS}) {
  ${RATE}
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      state isDraft headRefOid mergeable mergeStateStatus reviewDecision mergedAt closedAt
      labels(first: 20) { nodes { name } }
      timelineItems(itemTypes: [LABELED_EVENT], last: 50) { nodes { ... on LabeledEvent { createdAt label { name } actor { __typename login } } } }
      latestReviews(first: 20) { nodes { databaseId state author { login } commit { oid } } }
      reviewThreads(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${THREAD} } }
      comments(last: 50) { nodes { databaseId author { login } body createdAt } }
      commits(last: 1) { nodes { commit { oid committedDate statusCheckRollup { contexts(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${CONTEXT} } } } } } }
    }
  }
}`;

/** First page of a PR's review threads alone: `pr-threads` reads threads only, never checks. */
export const THREADS_QUERY = `query PrThreadsFirst(${VARS}) {
  ${RATE}
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    reviewThreads(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${THREAD} } } } }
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

export const QUERIES = Object.freeze([PR_QUERY, THREADS_QUERY, THREADS_PAGE_QUERY, CHECKS_PAGE_QUERY]);
export const MAX_PAGES = 10;
const BODY_MAX = 16000;

const firstLine = (s) => String(s ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
const clip = (s, n = BODY_MAX) => String(s ?? '').slice(0, n);
const login = (a) => a?.login ?? null;
const nodes = (c) => (Array.isArray(c?.nodes) ? c.nodes.filter(Boolean) : []);
const byNum = (a, b) => (a ?? 0) - (b ?? 0);
/** A thread comment's author as REST names it: GraphQL drops a GitHub App's `[bot]` suffix, its `__typename` Bot keeps it. */
const threadLogin = (a) => {
  const l = login(a);
  return l && a?.__typename === 'Bot' && !/\[bot\]$/i.test(l) ? `${l}[bot]` : l;
};

/** `gh api graphql` arguments for one query (repo split into owner and name; the number sent as an integer). */
export function graphqlArgs(query, { repo, number }, after) {
  const [owner, name] = repo.split('/');
  const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`];
  if (after) args.push('-f', `after=${after}`);
  return args;
}

/**
 * One review thread: its root (`id`, the review-comment id replies go to), its GraphQL node id (`threadId`, the id
 * resolveReviewThread takes) and its last comment (`comments(last: 1)` is the newest comment however long the
 * thread is, so no comment paging is needed), with its resolved and outdated flags. An outdated thread has no
 * `line`; its `originalLine` stands in. A Bot author's login gets its `[bot]` suffix back (`threadLogin`).
 */
function normalizeThread(t) {
  const root = nodes(t.root)[0] || {};
  const last = nodes(t.last).at(-1) || root;
  return {
    id: root.databaseId ?? null,
    threadId: t.id ?? null,
    path: t.path ?? null,
    line: t.line ?? t.originalLine ?? null,
    resolved: Boolean(t.isResolved),
    outdated: Boolean(t.isOutdated),
    count: t.root?.totalCount ?? 1,
    author: threadLogin(root.author),
    body: clip(root.body, 1000),
    last: { id: last.databaseId ?? null, author: threadLogin(last.author), body: clip(last.body, 1000) },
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
    labelEvents: nodes(pr.timelineItems).filter((e) => e.label?.name && e.createdAt).map((e) => ({ label: e.label.name, at: e.createdAt, actor: threadLogin(e.actor) }))
      .sort((a, b) => a.at.localeCompare(b.at) || a.label.localeCompare(b.label)),
    headCommittedAt: commit?.committedDate ?? null,
    reviews: nodes(pr.latestReviews).map((r) => ({ id: r.databaseId ?? null, author: login(r.author), state: r.state ?? null, commit: r.commit?.oid ?? null })).sort((a, b) => byNum(a.id, b.id)),
    threads: threads.map(normalizeThread).sort((a, b) => byNum(a.id, b.id)),
    comments: nodes(pr.comments).map((c) => ({ id: c.databaseId ?? null, author: login(c.author), body: clip(c.body), createdAt: c.createdAt ?? null })).sort((a, b) => byNum(a.id, b.id)),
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
 * The nodes of a connection and its follow-up pages (at most MAX_PAGES): `pick` finds the connection in a page's
 * pullRequest. `state` counts the calls, keeps the newest rate limit and turns `complete` off past MAX_PAGES.
 */
async function follow(gh, pr, query, first, pick, state) {
  const all = [...nodes(first)];
  let info = first?.pageInfo;
  for (let page = 0; info?.hasNextPage && info.endCursor; page += 1) {
    if (page >= MAX_PAGES) { state.complete = false; break; }
    state.calls += 1;
    const more = parse(await gh(graphqlArgs(query, pr, info.endCursor)));
    state.rate = more?.rateLimit ?? state.rate;
    const conn = pick(more?.repository?.pullRequest);
    all.push(...nodes(conn));
    info = conn?.pageInfo;
  }
  return all;
}

/**
 * Read one PR: one `gh api graphql` call, plus follow-up pages only when it has more than 100 threads or checks
 * (at most MAX_PAGES each; beyond that the snapshot is marked incomplete). Returns `{ snapshot, hash, rate, calls }`.
 */
export async function fetchSnapshot(pr, gh) {
  const data = parse(await gh(graphqlArgs(PR_QUERY, pr)));
  const node = data?.repository?.pullRequest;
  if (!node) throw new Error(`${pr.repo}#${pr.number}: pull request not found`);
  const state = { calls: 1, rate: data.rateLimit ?? null, complete: true };
  const threads = await follow(gh, pr, THREADS_PAGE_QUERY, node.reviewThreads, (p) => p?.reviewThreads, state);
  const rollup = (p) => nodes(p?.commits)[0]?.commit?.statusCheckRollup?.contexts;
  const contexts = await follow(gh, pr, CHECKS_PAGE_QUERY, rollup(node), rollup, state);
  const snapshot = normalizeSnapshot(node, { threads, contexts, complete: state.complete });
  return { snapshot, hash: snapshotHash(snapshot), rate: state.rate, calls: state.calls };
}

/**
 * Every review thread of one PR, resolved or not, all pages (THREADS_QUERY, then THREADS_PAGE_QUERY past 100; at
 * most MAX_PAGES follow-ups, else `complete` is false). Returns `{ threads, complete, calls }`, threads normalized
 * and sorted by root id as in a snapshot.
 */
export async function fetchThreads(pr, gh) {
  const data = parse(await gh(graphqlArgs(THREADS_QUERY, pr)));
  const node = data?.repository?.pullRequest;
  if (!node) throw new Error(`${pr.repo}#${pr.number}: pull request not found`);
  const state = { calls: 1, rate: data.rateLimit ?? null, complete: true };
  const threads = await follow(gh, pr, THREADS_PAGE_QUERY, node.reviewThreads, (p) => p?.reviewThreads, state);
  return { threads: threads.map(normalizeThread).sort((a, b) => byNum(a.id, b.id)), complete: state.complete, calls: state.calls };
}
