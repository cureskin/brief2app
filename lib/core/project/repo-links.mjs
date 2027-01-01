// How the repos of a project are linked to each other: the list `projects.<name>.links` of the org config. Scripts
// only: the links are read from the script-built system map and system index (calls, contracts and their generated
// clients, data stores, queues) and from the repos' workflow facts (workflows that call or deploy another repo of the
// project). The system mapper may correct a link with a reason (`link-corrections.json` in the profile: remove one or
// change its kind or evidence); it can never add one. Deterministic: the same inputs give the same list.
import { assertValid } from '../../util/validate.mjs';

export const LINK_KINDS = ['calls-http', 'generated-client', 'shared-store', 'queue', 'deploys', 'ci-workflow'];
export const CORRECTIONS_FILE = 'link-corrections.json';
const MAX_VIA = 120;

const short = (text) => {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > MAX_VIA ? `${t.slice(0, MAX_VIA - 1)}…` : t;
};

const key = (l) => `${l.from}\0${l.to}\0${l.kind}\0${l.via}`;
const order = (a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || a.kind.localeCompare(b.kind) || a.via.localeCompare(b.via);

/** One link per pair of repos that share something with no direction (a store, a queue): from the first name to the second. */
function pairs(users) {
  const out = [];
  const names = [...new Set(users)].sort();
  for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) out.push([names[i], names[j]]);
  return out;
}

/** The operations of a contract that name the link, at most three: the evidence of a generated-client link. */
const operationsOf = (contract) => (contract?.operations ?? []).slice(0, 3).join(', ') || contract?.id || 'contract';

/**
 * Links from a system map (and the system index, for workflow links): every cross-repo relation the scripts found.
 * A call through a contract that has generated clients is `generated-client` (via: its operations), another http, grpc
 * or graphql call `calls-http` (via: the contract or the call's description), a queue or event call `queue`, a database
 * call `shared-store`. Data stores and queues add their repos (a store with an owner links every other repo to it;
 * else the repos that share it, per pair), with the entities or the id as evidence. Package and other dependencies are
 * not repo links of these kinds and are left out.
 */
export function deriveLinks({ systemMap, index = null }) {
  const links = [];
  const add = (from, to, kind, via) => { if (from && to && from !== to) links.push({ from, to, kind, via: short(via) || kind }); };
  const contracts = new Map((systemMap.contracts ?? []).map((c) => [c.id, c]));
  for (const c of systemMap.calls ?? []) {
    const contract = contracts.get(c.contract);
    if (c.via === 'http' || c.via === 'grpc' || c.via === 'graphql') {
      if (contract?.generatedClients?.length) add(c.from, c.to, 'generated-client', operationsOf(contract));
      else add(c.from, c.to, 'calls-http', c.contract ?? c.description ?? c.via);
    } else if (c.via === 'queue' || c.via === 'event') add(c.from, c.to, 'queue', c.contract ?? c.description ?? c.via);
    else if (c.via === 'database') add(c.from, c.to, 'shared-store', c.contract ?? c.description ?? 'database');
  }
  for (const s of systemMap.dataStores ?? []) {
    const users = [...new Set([...s.readers, ...s.writers, ...(s.owner ? [s.owner] : [])])];
    const via = (s.entities?.length ? `${s.id}: ${s.entities.slice(0, 3).join(', ')}` : s.id);
    if (s.owner) for (const u of users.filter((x) => x !== s.owner)) add(u, s.owner, 'shared-store', via);
    else for (const [a, b] of pairs(users)) add(a, b, 'shared-store', via);
  }
  for (const q of systemMap.queues ?? []) {
    const producers = new Set(q.producers);
    const consumers = new Set(q.consumers);
    const both = [...producers].filter((p) => consumers.has(p));
    if (both.length && new Set([...producers, ...consumers]).size === both.length) for (const [a, b] of pairs(both)) add(a, b, 'queue', q.id);
    else for (const p of producers) for (const c of consumers) add(p, c, 'queue', q.id);
  }
  for (const l of index?.workflowLinks ?? []) add(l.from, l.to, l.kind, l.via);
  const seen = new Set();
  return links.filter((l) => !seen.has(key(l)) && seen.add(key(l))).sort(order);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Workflow links from the repos' facts (`repos`: [{ name, facts }]): a job of a workflow in repo A that uses a workflow or
 * action of repo B, or runs a command naming B's GitHub repo (`gh workflow run -R owner/B`, `repos/owner/B/dispatches`),
 * where B is another repo of the project. `deploys` when the job has an environment or the workflow, the job or the
 * reference says deploy or release, else `ci-workflow`. Evidence: the workflow file.
 */
export function workflowLinks(repos) {
  const remotes = repos.map((r) => ({ name: r.name, remote: r.facts?.repoMap?.remote })).filter((r) => r.remote);
  const out = [];
  const seen = new Set();
  for (const a of repos) {
    for (const wf of a.facts?.workflows ?? []) {
      for (const job of wf.jobs ?? []) {
        const texts = [job.uses, ...(job.actions ?? []), ...(job.runs ?? [])].filter(Boolean);
        for (const b of remotes.filter((x) => x.name !== a.name)) {
          const re = new RegExp(`(^|[^A-Za-z0-9_.-])${escapeRe(b.remote)}(?:[/@\\s"']|$)`, 'i');
          const hit = texts.find((t) => re.test(String(t)));
          if (!hit) continue;
          const deploy = job.environment || /deploy|release/i.test(`${wf.path} ${wf.name ?? ''} ${job.id} ${hit}`);
          const link = { from: a.name, to: b.name, kind: deploy ? 'deploys' : 'ci-workflow', via: short(wf.path) };
          if (!seen.has(key(link))) { seen.add(key(link)); out.push(link); }
        }
      }
    }
  }
  return out.sort(order);
}

/**
 * Apply the system mapper's corrections (`link-corrections.json`): each names an existing link and a reason; `remove`
 * drops it, `edit` changes its kind or evidence. A correction that matches no link is an error: the mapper cannot add one.
 * Returns { links, applied, errors }.
 */
export function applyCorrections(links, corrections) {
  const errors = [];
  const applied = [];
  let next = links.map((l) => ({ ...l }));
  for (const [i, c] of (corrections?.corrections ?? []).entries()) {
    const at = next.findIndex((l) => l.from === c.from && l.to === c.to && l.kind === c.kind && l.via === c.via);
    if (at < 0) { errors.push(`${CORRECTIONS_FILE} corrections[${i}]: no link ${c.from} -> ${c.to} (${c.kind}, ${c.via}): a correction changes a link the scripts found, it never adds one`); continue; }
    if (c.action === 'remove') next.splice(at, 1);
    else {
      if (!c.set?.kind && !c.set?.via) { errors.push(`${CORRECTIONS_FILE} corrections[${i}]: "edit" needs set.kind or set.via`); continue; }
      next[at] = { ...next[at], ...(c.set.kind ? { kind: c.set.kind } : {}), ...(c.set.via ? { via: short(c.set.via) } : {}) };
    }
    applied.push({ ...c });
  }
  const seen = new Set();
  next = next.filter((l) => !seen.has(key(l)) && seen.add(key(l))).sort(order);
  return { links: next, applied, errors };
}

/** The checked links of a project: derived, then corrected. `corrections` is the parsed link-corrections.json or null. */
export function repoLinks({ systemMap, index = null, corrections = null, repos = null }) {
  if (corrections) assertValid('link-corrections.schema.json', corrections, CORRECTIONS_FILE);
  const derived = deriveLinks({ systemMap, index });
  const { links, applied, errors } = applyCorrections(derived, corrections);
  const names = repos ?? systemMap.repos.map((r) => r.name);
  for (const l of links) for (const r of [l.from, l.to]) if (!names.includes(r)) errors.push(`link ${l.from} -> ${l.to}: ${r} is not a repo of the project`);
  return { links, derived: derived.length, applied, errors: [...new Set(errors)] };
}

/** What changed between two link lists: { added, removed } (an edited link is one removed and one added). */
export function linksDiff(before = [], after = []) {
  const b = new Set(before.map(key));
  const a = new Set(after.map(key));
  return { added: after.filter((l) => !b.has(key(l))), removed: before.filter((l) => !a.has(key(l))) };
}

export const linkLine = (l) => `${l.from} -> ${l.to} (${l.kind}: ${l.via})`;
