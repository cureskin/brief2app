// Code-graph engines behind the script interfaces (ADR-029, ADR-030). codebase-memory-mcp adds cross-repo HTTP
// links and route-to-handler edges to the system map; codegraph adds an impact/affected set to `impact analyze` and
// a router flow map (route, screen, navigation) for UI repos. The engines are required: the plugin installs them at
// their pinned versions into its data dir (install.mjs; `ensureEngines` before onboarding, runs and impact) and a
// command stops with a clear error when one cannot be installed or run, unless the org sets `engines.<key>: off`.
// Their items only add to what the scripts found, each tagged `source: script|engine|both` (engine items also
// `engine: "<id>@<version>"`); on a disagreement the script's item stays and the conflict is listed under
// `engineConflicts`. With an engine off, every output is what the scripts alone give, plus `engines: []`.
// Every use or skip is measured in engine-report.json (added, confirmed, contradicted, time, cost) for the
// human's trial and the retro. No thresholds, no gate. Agents read the merged JSON only, never an engine.
import fs from 'node:fs';
import * as cbm from './codebase-memory.mjs';
import * as cg from './codegraph.mjs';
import { enginePins, ensureEngine, engineDataDir, platformKey } from './install.mjs';
import { PINNED } from '../tools.mjs';
import { unitRepo, unitPath } from '../../core/impact/impact.mjs';
import { pathsOverlap } from '../../util/glob.mjs';

/** Engine id -> factory `create({ run, dataDir, git })` returning the Engine interface. */
export const ENGINES = Object.freeze({ [cbm.ID]: cbm.create, [cg.ID]: cg.create });

/** Org config key (`engines.<key>`) -> the engines it may name; `auto` picks the first. */
export const ENGINE_KEYS = Object.freeze({ systemMap: Object.freeze([cbm.ID]), impact: Object.freeze([cg.ID]) });

/** Report call sites: the config key that governs each and the agent role that reads its merged output. */
export const CALL_SITES = Object.freeze({
  systemMap: Object.freeze({ key: 'systemMap', readers: Object.freeze(['system-mapper']) }),
  flows: Object.freeze({ key: 'impact', readers: Object.freeze(['system-mapper']) }),
  impact: Object.freeze({ key: 'impact', readers: Object.freeze(['impact-analyst']) }),
});

export const SETTINGS = Object.freeze(['auto', 'off']);
export const MAX_EXAMPLES = 20;
export const REPORT_FILE = 'engine-report.json';
const LISTED = new Set(['ran', 'failed', 'unavailable']);
const CODE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** `engines.<key>` of the effective config: auto (default), off, or an engine id. */
export function settingOf(config, key) {
  const v = config?.engines?.[key];
  return v === undefined || v === null || v === '' ? 'auto' : String(v);
}

export { engineDataDir };

/**
 * What a command may use: the config, the engines dir (installed engines and their indexes), the runner and
 * factories (tests inject fakes). Call sites push their report sections to `updates`, which the CLI writes with
 * writeReport(). `required` (the CLI's commands): an engine that is not off must run; a missing one is
 * `unavailable` and requiredFailures() names it. Without it (library use), auto skips a missing engine.
 */
export function planEngines({ config = null, dataDir, run, git, factories = ENGINES, clock = () => Date.now(), required = false } = {}) {
  return { config, dir: engineDataDir(dataDir), run, git, factories, clock, required, updates: [] };
}

/** The engine id a config key names: its own for auto/off, else the named one. */
export const engineIdOf = (config, key) => {
  const setting = settingOf(config, key);
  return SETTINGS.includes(setting) ? ENGINE_KEYS[key][0] : setting;
};

/**
 * Resolve the engine for a config key. Returns { engine, entry }: `engine` only when the pinned version is ready;
 * `entry` = { id, version (pinned), status, reason?, found? } with status off | skipped (auto, not installed, only
 * when the plan is not required) | unavailable (missing, unreadable version, or version mismatch) | ran (the caller
 * sets failed).
 */
export function resolveEngine(plan, key, { repo } = {}) {
  const setting = settingOf(plan.config, key);
  const id = SETTINGS.includes(setting) ? ENGINE_KEYS[key][0] : setting;
  const base = { id, version: PINNED[id] ?? 'unknown' };
  if (setting === 'off') return { engine: null, entry: { ...base, status: 'off', reason: `engines.${key} is off in the org config` } };
  if (!ENGINE_KEYS[key].includes(id) || !plan.factories[id]) return { engine: null, entry: { ...base, status: 'unavailable', reason: `engines.${key}: "${setting}" is not an engine for this call site (${ENGINE_KEYS[key].join(', ')})` } };
  const engine = plan.factories[id]({ run: plan.run, dataDir: plan.dir, git: plan.git, clock: plan.clock });
  const a = engine.available({ repo });
  if (a.ok) return { engine, entry: { ...base, status: 'ran' } };
  if (!a.found) return { engine: null, entry: { ...base, status: setting === 'auto' && !plan.required ? 'skipped' : 'unavailable', reason: a.reason } };
  return { engine: null, entry: { ...base, status: 'unavailable', reason: a.reason, ...(a.version ? { found: a.version } : {}) } };
}

/** The `engines` list of an output: engines that ran, failed or were unavailable (skipped and off go to the report only). */
export const listedEngines = (entries) => uniqueBy(entries.filter((e) => LISTED.has(e.status)), (e) => e.id).map(({ id, version, status, reason }) => ({ id, version, status, ...(reason ? { reason } : {}) }));

export const engineTag = (entry) => `${entry.id}@${entry.version}`;

function uniqueBy(xs, key) {
  const seen = new Set();
  return xs.filter((x) => (seen.has(key(x)) ? false : seen.add(key(x))));
}

/** Time a call: returns [result, ms]. */
function timed(plan, fn) {
  const t0 = plan.clock();
  const r = fn();
  return [r, Math.max(0, Math.round(plan.clock() - t0))];
}

// ---- required engines: install on use, stop with a clear error (ADR-030)

/** A required engine that cannot be installed or run: the message names the engine, the step and the fix. */
export class EngineRequiredError extends Error {
  constructor(message, failures) {
    super(message);
    this.name = 'EngineRequiredError';
    this.failures = failures;
  }
}

const SOURCE_HOST = { release: 'github.com (release downloads)', npm: 'the npm registry (registry.npmjs.org or your mirror)' };

/** The fix line of a failure: how to get the engine, or how to run without it. */
function fixFor(id, keys, pin) {
  const off = keys.map((k) => `engines.${k}: off`).join(' and ');
  const get = pin ? `make ${SOURCE_HOST[pin.kind] ?? 'the engine source'} reachable and run "brief2app engines install --engine ${id}", or put ${id} ${pin.version} on PATH` : `run "brief2app engines install --engine ${id}"`;
  return `Fix: ${get}; or set ${off} in the org config to run without it.`;
}

/**
 * Install (or confirm) the engines that the config's keys use, at their pins, before a step that needs them. For
 * each key that is not off: the plugin copy (no-op when present, installed otherwise, old pins pruned). When the
 * install fails, a pinned copy the engine finds itself (the repo's node_modules/.bin, then PATH) is used with a
 * warning. Failures of `required` keys throw EngineRequiredError; failures of other keys become warnings.
 * `searchDirs` (engines folders of other plugin data dirs) are looked in before a download: a pinned copy found there is
 * adopted (lib/infra/engines/install.mjs adopt, ADR-038). `keys` default to every key; `required` default to `keys`. Returns { engines: [{ id, version, keys, status:
 * present|installed|path|off, dir?, bin?, pruned? }], warnings }.
 */
export async function ensureEngines({ config = null, dataDir, searchDirs = [], step, keys = Object.keys(ENGINE_KEYS), required = keys, env = process.env, factories = ENGINES, run, fetchImpl, platform = platformKey() } = {}) {
  const dir = engineDataDir(dataDir);
  const pins = enginePins(env);
  const byId = new Map();
  const result = { engines: [], warnings: [] };
  for (const key of keys) {
    const id = engineIdOf(config, key);
    if (settingOf(config, key) === 'off') { result.engines.push({ id, version: PINNED[id] ?? 'unknown', keys: [key], status: 'off' }); continue; }
    if (!ENGINE_KEYS[key]?.includes(id)) throw new EngineRequiredError(`engines.${key}: "${id}" is not an engine for this call site (${(ENGINE_KEYS[key] ?? []).join(', ')})`, []);
    byId.set(id, [...(byId.get(id) ?? []), key]);
  }
  const failures = [];
  for (const [id, ks] of byId) {
    const pin = pins[id];
    try {
      const r = await ensureEngine(pin, { enginesDir: dir, searchDirs, offline: env.B2A_ENGINES_OFFLINE === '1', ...(run ? { run } : {}), ...(fetchImpl ? { fetchImpl } : {}), platform });
      result.engines.push({ ...r, keys: ks });
    } catch (err) {
      const reason = String(err.message).slice(0, 500);
      // A pinned copy outside the plugin (repo or PATH) keeps the step going; the plugin copy is still preferred.
      const fallback = factories[id]?.({ run, dataDir: dir }).available({});
      if (fallback?.ok) {
        result.engines.push({ id, version: pin.version, keys: ks, status: 'path', via: fallback.via });
        result.warnings.push(`${id} ${pin.version}: not installed by brief2app (${reason}); using the pinned copy found on ${fallback.via === 'local' ? "the repo's node_modules/.bin" : 'PATH'}`);
        continue;
      }
      failures.push({ id, version: pin.version, keys: ks, reason, required: ks.some((k) => required.includes(k)), pin });
    }
  }
  for (const f of failures.filter((x) => !x.required)) result.warnings.push(`${f.id} ${f.version} could not be installed (${f.reason}); it is not needed by ${step ?? 'this step'}, but later steps that use it will stop. ${fixFor(f.id, f.keys, f.pin)}`);
  const hard = failures.filter((x) => x.required);
  if (hard.length) {
    const lines = hard.map((f) => `${f.id} ${f.version} is required for ${step ?? 'this step'} (${f.keys.map((k) => `engines.${k}: ${settingOf(config, k)}`).join(', ')}) but could not be installed: ${f.reason}. ${fixFor(f.id, f.keys, f.pin)}`);
    throw new EngineRequiredError(lines.join('\n'), hard.map(({ pin: _pin, ...f }) => f));
  }
  return result;
}

/**
 * Engines of a required plan that did not run (unavailable or failed) at a call site whose key is not off:
 * [{ id, version, callSite, key, status, reason }]. Partial runs (some repos indexed) are not failures.
 */
export function requiredFailures(plan) {
  if (!plan.required) return [];
  return plan.updates
    .filter((u) => ['unavailable', 'failed'].includes(u.entry.status) && settingOf(plan.config, CALL_SITES[u.callSite].key) !== 'off')
    .map((u) => ({ id: u.entry.id, version: u.entry.version, callSite: u.callSite, key: CALL_SITES[u.callSite].key, status: u.entry.status, reason: u.entry.reason ?? u.section?.reason ?? null }));
}

/** The error of requiredFailures(): engine, call site, step and fix. */
export function requiredError(failures, step) {
  const lines = failures.map((f) => `${f.id} ${f.version} ${f.status === 'failed' ? 'failed' : 'could not run'} at ${f.callSite} of ${step}: ${f.reason ?? 'no reason given'}. `
    + `Fix: run "brief2app engines install --engine ${f.id}" and retry (check "brief2app engines status"); or set engines.${f.key}: off in the org config to run without it.`);
  return new EngineRequiredError(lines.join('\n'), failures);
}

// ---- the report

const example = (i) => ({ kind: i.kind, ...(i.repo ? { repo: i.repo } : {}), path: i.path, ...(i.line ? { line: i.line } : {}), ...(i.target ? { target: i.target } : {}) });

function bucket(items, verdict) {
  const xs = items.filter((i) => i.verdict === verdict);
  return { count: xs.length, examples: xs.slice(0, MAX_EXAMPLES).map(example) };
}

/** One call site's section: verdict counts with up to 20 examples each, time, and the run's facts. */
export function section({ status, reason, items = [], scriptOnly = 0, time = {}, extra = {}, now = new Date() }) {
  return {
    status, ...(reason ? { reason } : {}), at: now.toISOString(),
    added: bucket(items, 'added'), confirmed: bucket(items, 'confirmed'), contradicted: bucket(items, 'contradicted'), scriptOnly,
    time: { indexMs: time.indexMs ?? 0, queryMs: time.queryMs ?? 0, indexBytes: time.indexBytes ?? 0 },
    cost: null, costReason: status === 'ran' ? 'not joined yet: "brief2app engines report" joins the cost ledger' : `engine ${status}: no engine items were read`,
    ...extra,
  };
}

const skippedSection = (entry, now) => section({ status: entry.status, reason: entry.reason, now });

/**
 * Merge call-site sections into a report (schemas/engine-report.schema.json). `updates`: [{ entry, callSite,
 * section }]. Sections of other call sites already in `existing` stay; the engine's status is the best of its
 * call sites (ran > failed > unavailable > skipped > off).
 */
export function mergeReport(existing, { scope, updates, now = new Date() }) {
  const report = existing && existing.version === 1 ? structuredClone(existing) : { version: 1, scope, generatedAt: now.toISOString(), engines: [] };
  report.scope = scope ?? report.scope;
  report.generatedAt = now.toISOString();
  const rank = ['ran', 'failed', 'unavailable', 'skipped', 'off'];
  for (const u of updates) {
    let e = report.engines.find((x) => x.id === u.entry.id);
    if (!e) { e = { id: u.entry.id, version: u.entry.version, status: u.entry.status, callSites: {} }; report.engines.push(e); }
    e.version = u.entry.version;
    e.callSites[u.callSite] = u.section;
    const best = Object.values(e.callSites).map((s) => s.status).sort((a, b) => rank.indexOf(a) - rank.indexOf(b))[0];
    const why = Object.values(e.callSites).find((s) => s.status === best && s.reason)?.reason;
    e.status = best;
    if (best !== 'ran' && why) e.reason = why;
    else delete e.reason;
    if (u.entry.found) e.found = u.entry.found;
  }
  report.engines.sort((a, b) => a.id.localeCompare(b.id));
  return report;
}

/**
 * Fill `cost` of every section from cost-ledger entries ([{ role, taskId?, inputTokens, outputTokens,
 * cacheReadTokens?, cacheWriteTokens?, usd }]): the reading role's ledger cost times the share of engine-only
 * items in the merged output (added / (added + confirmed + scriptOnly)), keyed by role and task. `null` with a
 * reason when there is no ledger or no entry of the reading role. The engines' own runs are local (no API spend).
 */
export function joinCost(report, ledger) {
  for (const e of report.engines) {
    for (const [site, s] of Object.entries(e.callSites)) {
      const roles = CALL_SITES[site]?.readers ?? [];
      const fail = (why) => { s.cost = null; s.costReason = why; };
      if (s.status !== 'ran') { fail(`engine ${s.status}: no engine items were read`); continue; }
      if (!ledger) { fail('no cost ledger for this scope (the cost data of PR-03 is missing)'); continue; }
      const entries = ledger.filter((x) => roles.includes(x.role));
      if (!entries.length) { fail(`no ledger entries of ${roles.join(', ')} (the agent that reads the merged output) yet`); continue; }
      const total = s.added.count + s.confirmed.count + s.scriptOnly;
      const share = total ? s.added.count / total : 0;
      const byKey = new Map();
      for (const x of entries) {
        const k = `${x.role}|${x.taskId ?? ''}`;
        const cur = byKey.get(k) ?? { role: x.role, taskId: x.taskId ?? null, tokens: 0, usd: 0 };
        cur.tokens += (x.inputTokens ?? 0) + (x.outputTokens ?? 0) + (x.cacheReadTokens ?? 0) + (x.cacheWriteTokens ?? 0);
        cur.usd += x.usd ?? 0;
        byKey.set(k, cur);
      }
      const byTask = [...byKey.values()].map((x) => ({ ...x, tokens: Math.round(x.tokens * share), usd: round(x.usd * share) }));
      s.cost = { method: 'reading role ledger cost x share of engine-only items in the merged output', share: round(share, 4), tokens: byTask.reduce((a, x) => a + x.tokens, 0), usd: round(byTask.reduce((a, x) => a + x.usd, 0)), entries: entries.length, byTask };
      delete s.costReason;
    }
  }
  return report;
}

const round = (n, d = 6) => Math.round(n * 10 ** d) / 10 ** d;

/** Read a ledger.jsonl into entries, or null when the file does not exist. */
export function readLedger(file) {
  if (!file || !fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

// ---- unit and path helpers

/** True when two units (`<repo>:<path or glob>[#symbol]`) can name a common file. */
export const unitsOverlap = (a, b) => unitRepo(a) === unitRepo(b) && pathsOverlap(unitPath(a), unitPath(b));

/** A route path with parameters made comparable: `/orders/:id`, `/orders/{id}` -> `/orders/{}`. */
export const normRoute = (p) => (String(p ?? '').trim().replace(/\{[^}]*\}|:[A-Za-z_]\w*/g, '{}').replace(/\/+$/, '') || '/');

/** Same route, or one is the other behind a mount or proxy prefix (`/api/v1/orders/{}` vs `/orders/{}`). */
export function routesMatch(a, b) {
  const x = normRoute(a);
  const y = normRoute(b);
  if (x === y) return true;
  const [long, short] = x.length > y.length ? [x, y] : [y, x];
  return short !== '/' && short.startsWith('/') && long.endsWith(short);
}

// ---- system map: codebase-memory-mcp links and routes, codegraph router flows

/**
 * Merge engine links and routes into the script's calls and routes. `links`: [{ kind: 'link', from, to, method,
 * path, file, line }] (cross-repo HTTP calls), [{ kind: 'route', repo, method, path, file, line, handler }]
 * (route-to-handler). The OpenAPI specs decide which repo owns a method and path: an engine link to another repo
 * is a contradiction (the script's contract stays). A route the script found in another file is a contradiction.
 * Returns { calls, routes, conflicts, items, scriptOnly }.
 */
export function mergeSystemMap({ calls, routes = [], specs = [], contracts = [], items: engineItems, tag }) {
  const outCalls = calls.map((c) => ({ ...c, source: 'script' }));
  const outRoutes = routes.map((r) => ({ ...r, source: 'script' }));
  const conflicts = [];
  const items = [];
  const added = new Map(); // from|to -> [links]
  const owner = (method, p) => specs.find((s) => s.operations.some((o) => o.method?.toUpperCase() === String(method ?? '').toUpperCase() && routesMatch(o.path, p)))?.repo ?? null;
  for (const l of engineItems.filter((x) => x.kind === 'link')) {
    const target = `${l.to} ${String(l.method ?? '').toUpperCase()} ${l.path}`.trim();
    const it = { kind: 'link', repo: l.from, path: l.file, line: l.line, target };
    const own = l.method && l.path ? owner(l.method, l.path) : null;
    if (own && own !== l.to) {
      items.push({ ...it, verdict: 'contradicted' });
      conflicts.push({ kind: 'link', from: l.from, method: String(l.method).toUpperCase(), path: l.path, file: l.file, ...(l.line ? { line: l.line } : {}), script: own, engine: l.to, kept: 'script', reason: `the OpenAPI spec of ${own} owns ${String(l.method).toUpperCase()} ${l.path}` });
      continue;
    }
    const hit = outCalls.filter((c) => c.from === l.from && c.to === l.to && c.via === 'http');
    if (hit.length) {
      hit.forEach((c) => { c.source = 'both'; c.engine = tag; });
      items.push({ ...it, verdict: 'confirmed' });
      continue;
    }
    items.push({ ...it, verdict: 'added' });
    added.set(`${l.from}|${l.to}`, [...(added.get(`${l.from}|${l.to}`) ?? []), l]);
  }
  for (const [k, ls] of [...added].sort((a, b) => a[0].localeCompare(b[0]))) {
    const [from, to] = k.split('|');
    const e = ls[0];
    const contract = contracts.find((c) => c.owner === to)?.id;
    outCalls.push({ from, to, via: 'http', ...(contract ? { contract } : {}), description: `${ls.length} HTTP call site${ls.length > 1 ? 's' : ''} found by ${tag}, for example ${String(e.method ?? '').toUpperCase()} ${e.path} in ${e.file}${e.line ? `:${e.line}` : ''}`.replace(/\s+/g, ' '), source: 'engine', engine: tag });
  }
  for (const r of engineItems.filter((x) => x.kind === 'route' && CODE_RE.test(x.file ?? ''))) {
    const method = String(r.method).toUpperCase();
    const it = { kind: 'route', repo: r.repo, path: r.file, line: r.line, target: `${method} ${r.path}` };
    const same = outRoutes.filter((s) => s.source !== 'engine' && s.repo === r.repo && String(s.method).toUpperCase() === method && routesMatch(s.path, r.path));
    if (!same.length) {
      items.push({ ...it, verdict: 'added' });
      if (!outRoutes.some((s) => s.source === 'engine' && s.repo === r.repo && s.method === method && s.path === r.path && s.file === r.file)) {
        outRoutes.push({ repo: r.repo, method, path: r.path, file: r.file, ...(r.line ? { line: r.line } : {}), ...(r.handler ? { handler: r.handler } : {}), source: 'engine', engine: tag });
      }
    } else if (same.some((s) => s.file === r.file)) {
      for (const s of same.filter((x) => x.file === r.file)) {
        s.source = 'both';
        s.engine = tag;
        if (r.handler && !s.handler) s.handler = r.handler;
      }
      items.push({ ...it, verdict: 'confirmed' });
    } else {
      items.push({ ...it, verdict: 'contradicted' });
      conflicts.push({ kind: 'route', repo: r.repo, method, path: r.path, file: r.file, ...(r.line ? { line: r.line } : {}), script: same[0].file, engine: r.file, kept: 'script', reason: `the script found ${method} ${same[0].path} in ${same[0].file}` });
    }
  }
  const scriptOnly = outCalls.filter((c) => c.source === 'script' && c.via === 'http').length + outRoutes.filter((r) => r.source === 'script').length;
  return { calls: outCalls, routes: outRoutes, conflicts, items, scriptOnly };
}

/**
 * Router flows of UI repos (codegraph): each route with its screen and where users navigate from, plus the
 * generated-client calls the script found in the screen file (`source: script`). A flow whose screen lies on a
 * flow of the existing system map is `both`; flows have no contradictions (the script has no router map).
 */
export function mergeFlows({ flows, existingFlows = [], clientRefs = [], tag }) {
  const items = [];
  const out = [];
  const matched = new Set();
  for (const f of flows) {
    const screenFile = f.screen?.file ?? f.file;
    const unit = `${f.repo}:${screenFile}`;
    const on = existingFlows.filter((x) => [...(x.entryPoints ?? []), ...(x.paths ?? [])].some((p) => unitsOverlap(unit, p)));
    on.forEach((x) => matched.add(x.id));
    const calls = clientRefs.filter((r) => r.repo === f.repo && r.file === screenFile).map((r) => ({ operationId: r.operationId, method: r.method, file: r.file, lines: r.lines, source: 'script' }));
    out.push({ repo: f.repo, route: f.route, file: f.file, ...(f.line ? { line: f.line } : {}), screen: f.screen ?? null, navigatedFrom: f.navigatedFrom ?? [], calls,
      source: on.length ? 'both' : 'engine', engine: tag, ...(on.length ? { flows: on.map((x) => x.id) } : {}) });
    items.push({ kind: 'flow', repo: f.repo, path: f.file, line: f.line, target: `${f.route} -> ${screenFile}`, verdict: on.length ? 'confirmed' : 'added' });
  }
  const repos = new Set(flows.map((f) => f.repo));
  const scriptOnly = existingFlows.filter((x) => !matched.has(x.id) && (x.entryPoints ?? []).some((p) => repos.has(unitRepo(p)))).length;
  return { flows: out, items, scriptOnly };
}

/**
 * The system-map engines for `onboard system-index`: codebase-memory-mcp indexes every repo together (one
 * combined index, then the cross-repo pass; never a single-repo re-index) for links and routes; codegraph indexes
 * each UI repo for its router flows. Pushes report sections to plan.updates.
 * `ctx`: { project, repos: [{ name, dir, ref? }], uiRepos: [names], calls, routes, specs, contracts,
 * existingFlows, clientRefs: () => refs }. Returns { calls, routes, uiFlows, engines, engineConflicts, crossRepoEdges }.
 */
export function systemMapEngines(plan, ctx) {
  const now = () => new Date(plan.clock());
  const entries = [];
  const result = { calls: ctx.calls, routes: ctx.routes, uiFlows: [], engineConflicts: [] };

  // codebase-memory-mcp: links and routes.
  const sm = resolveEngine(plan, 'systemMap', { repo: ctx.repos[0]?.dir });
  if (sm.engine) {
    const [idx, indexMs] = timed(plan, () => sm.engine.index({ repos: ctx.repos, project: ctx.project }));
    const [found, queryMs] = timed(plan, () => (idx.indexed.length ? sm.engine.links() : []));
    const extra = { crossRepoEdges: idx.crossRepoEdges, ...(idx.crossRepoReason ? { crossRepoReason: idx.crossRepoReason } : {}), repos: ctx.repos.map((r) => r.name) };
    if (!idx.indexed.length) {
      sm.entry.status = 'failed';
      sm.entry.reason = `index failed: ${idx.failed.map((f) => `${f.repo}: ${f.reason}`).join('; ')}`.slice(0, 500);
      plan.updates.push({ entry: sm.entry, callSite: 'systemMap', section: section({ status: 'failed', reason: sm.entry.reason, time: { indexMs, indexBytes: idx.indexBytes }, extra, now: now() }) });
    } else {
      const tag = engineTag(sm.entry);
      const m = mergeSystemMap({ calls: ctx.calls, routes: ctx.routes, specs: ctx.specs, contracts: ctx.contracts, items: found, tag });
      result.calls = m.calls;
      result.routes = m.routes;
      result.engineConflicts.push(...m.conflicts.map((c) => ({ ...c, by: tag })));
      result.crossRepoEdges = idx.crossRepoEdges;
      if (idx.failed.length) sm.entry.reason = `not indexed: ${idx.failed.map((f) => `${f.repo}: ${f.reason}`).join('; ')}`.slice(0, 500);
      plan.updates.push({ entry: sm.entry, callSite: 'systemMap', section: section({ status: 'ran', reason: sm.entry.reason, items: m.items, scriptOnly: m.scriptOnly, time: { indexMs, queryMs, indexBytes: idx.indexBytes }, extra, now: now() }) });
    }
  } else {
    plan.updates.push({ entry: sm.entry, callSite: 'systemMap', section: skippedSection(sm.entry, now()) });
  }
  entries.push(sm.entry);

  // codegraph: router flows of the UI repos.
  const ui = ctx.repos.filter((r) => ctx.uiRepos.includes(r.name));
  if (ui.length) {
    const fl = resolveEngine(plan, 'impact', { repo: ui[0].dir });
    if (fl.engine) {
      const [idx, indexMs] = timed(plan, () => fl.engine.index({ repos: ui }));
      const [flows, queryMs] = timed(plan, () => idx.indexed.flatMap((name) => fl.engine.flows({ repo: name })));
      if (!idx.indexed.length) {
        fl.entry.status = 'failed';
        fl.entry.reason = `index failed: ${idx.failed.map((f) => `${f.repo}: ${f.reason}`).join('; ')}`.slice(0, 500);
        plan.updates.push({ entry: fl.entry, callSite: 'flows', section: section({ status: 'failed', reason: fl.entry.reason, time: { indexMs, indexBytes: idx.indexBytes }, now: now() }) });
      } else {
        const m = mergeFlows({ flows, existingFlows: ctx.existingFlows, clientRefs: flows.length ? ctx.clientRefs() : [], tag: engineTag(fl.entry) });
        result.uiFlows = m.flows;
        if (idx.failed.length) fl.entry.reason = `not indexed: ${idx.failed.map((f) => `${f.repo}: ${f.reason}`).join('; ')}`.slice(0, 500);
        plan.updates.push({ entry: fl.entry, callSite: 'flows', section: section({ status: 'ran', reason: fl.entry.reason, items: m.items, scriptOnly: m.scriptOnly, time: { indexMs, queryMs, indexBytes: idx.indexBytes }, extra: { repos: ui.map((r) => r.name) }, now: now() }) });
      }
    } else {
      plan.updates.push({ entry: fl.entry, callSite: 'flows', section: skippedSection(fl.entry, now()) });
    }
    entries.push(fl.entry);
  }
  result.engines = listedEngines(entries);
  return result;
}

// ---- impact: codegraph's impact/affected set

/**
 * Add codegraph's impact to the script's report parts, for each repo the diff changed. Engine files and symbols
 * are dependents (`via: code`, `level: indirect`, `risk: low`); one the script already has becomes `both`.
 * Engine tests go to `engineTests`; where jest --findRelatedTests ran for the repo, a test jest does not list is
 * a contradiction (jest wins). `ctx`: { repos, changed, base, head, touched: Map, deps: [], testsOf: Map,
 * jestRepos: Set }. Mutates deps (tags) and returns { added, engineTests, conflicts, engines }.
 */
export function impactEngines(plan, ctx) {
  const now = () => new Date(plan.clock());
  const repos = ctx.repos.filter((r) => ctx.changed[r.name]?.length);
  const result = { added: [], engineTests: [], conflicts: [], engines: [] };
  if (!ctx.base || !ctx.head || !repos.length) {
    const off = settingOf(plan.config, 'impact') === 'off';
    const id = engineIdOf(plan.config, 'impact');
    const e = { id, version: PINNED[id] ?? 'unknown', status: off ? 'off' : 'skipped', reason: off ? 'engines.impact is off in the org config' : 'no diff: the engine runs only with --base and --head' };
    plan.updates.push({ entry: e, callSite: 'impact', section: skippedSection(e, now()) });
    return result;
  }
  const r0 = resolveEngine(plan, 'impact', { repo: repos[0].dir });
  if (!r0.engine) {
    plan.updates.push({ entry: r0.entry, callSite: 'impact', section: section({ status: r0.entry.status, reason: r0.entry.reason, extra: { base: ctx.base, head: ctx.head }, now: now() }) });
    result.engines = listedEngines([r0.entry]);
    return result;
  }
  const { engine, entry } = r0;
  const tag = engineTag(entry);
  const [idx, indexMs] = timed(plan, () => engine.index({ repos: repos.map((r) => ({ name: r.name, dir: r.dir, ref: ctx.head })) }));
  const items = [];
  let scriptOnly = 0;
  const notes = [];
  const [, queryMs] = timed(plan, () => {
    for (const r of repos.filter((x) => idx.indexed.includes(x.name))) {
      const res = engine.impact({ repo: r.name, dir: r.dir, base: ctx.base, head: ctx.head, files: ctx.changed[r.name] });
      notes.push(...(res.notes ?? []));
      const touchedHere = [...ctx.touched.keys()].filter((u) => unitRepo(u) === r.name);
      const firstOf = touchedHere[0];
      const seen = new Set();
      const units = [
        ...res.symbols.map((s) => ({ unit: `${r.name}:${s.path}#${s.symbol}`, file: s.path, line: s.line, of: s.of ? `${r.name}:${s.of}` : firstOf })),
        ...res.files.filter((f) => !res.symbols.some((s) => s.path === f.path)).map((f) => ({ unit: `${r.name}:${f.path}`, file: f.path, of: f.of ? `${r.name}:${f.of}` : firstOf })),
      ];
      const confirmedDeps = new Set();
      for (const u of units) {
        if (seen.has(u.unit) || !u.of || !/^[^#\s][^#]*$/.test(u.file ?? '')) continue;
        seen.add(u.unit);
        const fileUnit = `${r.name}:${u.file}`;
        if (touchedHere.some((t) => unitsOverlap(t, fileUnit))) continue; // the changed file itself: nothing new
        const it = { kind: 'symbol', repo: r.name, path: u.file, line: u.line, target: u.unit.split('#')[1] ?? null };
        const hit = ctx.deps.filter((d) => unitsOverlap(d.unit, fileUnit));
        if (hit.length) {
          hit.forEach((d) => { d.source = 'both'; d.engine = tag; confirmedDeps.add(d); });
          items.push({ ...it, verdict: 'confirmed' });
        } else {
          items.push({ ...it, verdict: 'added' });
          result.added.push({ unit: u.unit, of: u.of, via: 'code', level: 'indirect', risk: 'low', tests: [], source: 'engine', engine: tag });
        }
      }
      // Tests: the script's related tests of this repo (jest, else the static scan).
      const scriptTests = new Set([...ctx.testsOf.entries()].filter(([u]) => unitRepo(u) === r.name).flatMap(([, ts]) => ts));
      const engineTests = new Set();
      for (const t of res.tests) {
        const unit = `${r.name}:${t.path}`;
        if (engineTests.has(unit)) continue;
        engineTests.add(unit);
        const it = { kind: 'test', repo: r.name, path: t.path };
        if (scriptTests.has(unit)) {
          items.push({ ...it, verdict: 'confirmed' });
          result.engineTests.push({ unit, source: 'both', engine: tag });
        } else if (ctx.jestRepos.has(r.name)) {
          items.push({ ...it, verdict: 'contradicted', target: 'jest --findRelatedTests does not list it' });
          result.conflicts.push({ kind: 'test', repo: r.name, unit, script: 'not related (jest --listTests --findRelatedTests)', engine: 'affected', kept: 'script', reason: 'jest ran for this repo and does not list the test', by: tag });
        } else {
          items.push({ ...it, verdict: 'added' });
          result.engineTests.push({ unit, source: 'engine', engine: tag });
        }
      }
      scriptOnly += [...scriptTests].filter((u) => !engineTests.has(u)).length
        + ctx.deps.filter((d) => unitRepo(d.unit) === r.name && d.via === 'code' && !confirmedDeps.has(d)).length;
    }
  });
  if (!idx.indexed.length) {
    entry.status = 'failed';
    entry.reason = `index failed: ${idx.failed.map((f) => `${f.repo}: ${f.reason}`).join('; ')}`.slice(0, 500);
  } else if (idx.failed.length) {
    entry.reason = `not indexed: ${idx.failed.map((f) => `${f.repo}: ${f.reason}`).join('; ')}`.slice(0, 500);
  }
  plan.updates.push({ entry, callSite: 'impact', section: section({ status: entry.status, reason: entry.reason, items, scriptOnly, time: { indexMs, queryMs, indexBytes: idx.indexBytes },
    extra: { base: ctx.base, head: ctx.head, repos: repos.map((r) => r.name), ...(notes.length ? { notes: notes.slice(0, 20) } : {}) }, now: now() }) });
  result.engines = listedEngines([entry]);
  return result;
}
