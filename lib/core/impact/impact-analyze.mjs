// Impact analysis, script first: one compact impact-report.json per change, computed with no LLM. The chain:
// changed files (git diff base...head, or the analyst's seed when no code exists yet) -> OpenAPI operations that
// changed and which of them break clients (the plugin's own spec diff) -> the generated client methods of those
// operations -> their call sites across the workspace repos -> `nx show projects --affected` where Nx exists ->
// related tests (`jest --listTests --findRelatedTests`, else a static import scan) -> the flows of the system map.
// The impact-analyst agent reads this report and only adds judgement (wording, risk, gaps); it never explores files.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { listFiles, readText, parseSpec, specOperations, nxFacts } from '../project/repo-facts.mjs';
import { clientMethods, methodReferences } from '../project/system-index.mjs';
import { resolveTool, runTool, parseJsonOutput } from '../../infra/tools.mjs';
import { unitRepo, unitPath } from './impact.mjs';
import { pathsOverlap } from '../../util/glob.mjs';
import { impactEngines } from '../../infra/engines/index.mjs';

const TEST_FILE = /(^|\/)(__tests__|tests?|e2e|spec)\/.+\.[cm]?[jt]sx?$|\.(test|spec|e2e)\.[cm]?[jt]sx?$/;
const CODE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const SPEC_NAME = /(^|\/)(openapi|swagger)[^/]*\.(ya?ml|json)$|(^|\/)(openapi|swagger|api-spec|specs?)\/.+\.(ya?ml|json)$/i;

function gitRunner(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

const hasRef = (dir, ref, git) => { try { git(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]); return true; } catch { return false; } };
const showAt = (dir, ref, file, git) => { try { return git(dir, ['show', `${ref}:${file}`]); } catch { return null; } };

/** True when two units (`<repo>:<path or glob>[#symbol]`) can name a common file. */
export function unitsOverlap(a, b) {
  return unitRepo(a) === unitRepo(b) && pathsOverlap(unitPath(a), unitPath(b));
}

const MAX_DEPTH = 8;

/** A local `$ref` (`#/components/...`) resolved in the document; other refs stay as they are. */
function deref(doc, node, seen = new Set()) {
  let n = node;
  while (n && typeof n === 'object' && typeof n.$ref === 'string' && n.$ref.startsWith('#/') && !seen.has(n.$ref)) {
    seen.add(n.$ref);
    n = n.$ref.slice(2).split('/').map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~')).reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), doc);
  }
  return n && typeof n === 'object' ? n : null;
}

/** A schema with allOf parts merged (properties and required), refs resolved. */
function flatSchema(doc, node) {
  const s = deref(doc, node);
  if (!s?.allOf) return s;
  const parts = s.allOf.map((x) => flatSchema(doc, x)).filter(Boolean);
  return { ...s, properties: Object.assign({}, ...parts.map((x) => x.properties ?? {}), s.properties ?? {}), required: [...new Set([...parts.flatMap((x) => x.required ?? []), ...(s.required ?? [])])], allOf: undefined, type: s.type ?? parts.find((x) => x.type)?.type };
}

const typeOf = (s) => (s?.type === undefined ? null : JSON.stringify([s.type].flat().sort()));

/**
 * Breaking differences between two schemas. `mode`: `request` (removed or newly required fields break senders) or
 * `response` (removed fields break readers). Changed types break both. Returns reasons.
 */
function schemaBreaks(docB, docA, before, after, at, mode, depth = 0, seen = new Set()) {
  const pair = `${before?.$ref ?? ''}|${after?.$ref ?? ''}`;
  if (pair !== '|' && seen.has(pair)) return []; // a recursive schema: compared once per path
  const b = flatSchema(docB, before);
  const a = flatSchema(docA, after);
  if (!b || !a || depth > MAX_DEPTH) return [];
  const next = pair === '|' ? seen : new Set([...seen, pair]);
  const out = [];
  if (typeOf(b) && typeOf(a) && typeOf(b) !== typeOf(a)) return [`${at}: type ${[b.type].flat().join('|')} -> ${[a.type].flat().join('|')}`];
  const bp = b.properties ?? {};
  const ap = a.properties ?? {};
  for (const k of Object.keys(bp)) if (!(k in ap) && !(mode === 'request' && a.additionalProperties)) out.push(`${at}.${k} removed`);
  if (mode === 'request') for (const k of a.required ?? []) if (!(b.required ?? []).includes(k)) out.push(`${at}.${k} newly required`);
  for (const k of Object.keys(bp).filter((x) => x in ap)) out.push(...schemaBreaks(docB, docA, bp[k], ap[k], `${at}.${k}`, mode, depth + 1, next));
  if (b.items && a.items) out.push(...schemaBreaks(docB, docA, b.items, a.items, `${at}[]`, mode, depth + 1, next));
  return out;
}

/** Parameters of an operation (path-level merged with operation-level), keyed `in:name`, refs resolved. */
function paramsOf(doc, item, op) {
  const m = new Map();
  for (const p of [...(item.parameters ?? []), ...(op.parameters ?? [])].map((x) => deref(doc, x)).filter(Boolean)) m.set(`${p.in}:${p.name}`, p);
  return m;
}

/** The JSON (or first) media schema of a request body or response. */
const mediaSchema = (doc, node) => {
  const c = deref(doc, node)?.content ?? {};
  return (c['application/json'] ?? Object.values(c)[0])?.schema ?? deref(doc, node)?.schema;
};

/** Reasons the operation's change breaks existing clients (empty when it is compatible). */
export function operationBreaks(docB, itemB, opB, docA, itemA, opA) {
  const out = [];
  const pb = paramsOf(docB, itemB, opB);
  const pa = paramsOf(docA, itemA, opA);
  for (const [k, p] of pb) {
    const q = pa.get(k);
    if (!q) out.push(`parameter ${k} removed`);
    else {
      if (q.required && !p.required) out.push(`parameter ${k} newly required`);
      out.push(...schemaBreaks(docB, docA, p.schema, q.schema, `parameter ${k}`, 'request'));
    }
  }
  for (const [k, q] of pa) if (!pb.has(k) && q.required) out.push(`parameter ${k} added as required`);
  const rbB = deref(docB, opB.requestBody);
  const rbA = deref(docA, opA.requestBody);
  if (rbA?.required && !rbB?.required) out.push('request body newly required');
  if (rbB && rbA) out.push(...schemaBreaks(docB, docA, mediaSchema(docB, rbB), mediaSchema(docA, rbA), 'request body', 'request'));
  const resB = opB.responses ?? {};
  const resA = opA.responses ?? {};
  for (const code of Object.keys(resB)) {
    if (!(code in resA)) { if (/^2/.test(code)) out.push(`response ${code} removed`); continue; }
    out.push(...schemaBreaks(docB, docA, mediaSchema(docB, resB[code]), mediaSchema(docA, resA[code]), `response ${code}`, 'response'));
  }
  return out;
}

/**
 * Operations whose definition changed between two spec texts: added, removed or modified (by operationId), and
 * which changes break existing clients, with the reasons: removed or renamed operations, an operation moved to
 * another path or method, removed or newly required parameters and request fields, removed response fields and
 * changed types. Compatible changes (new optional fields, deprecation, descriptions) are not breaking.
 */
export function specDiff(beforeText, afterText, file) {
  const before = parseSpec(beforeText, file);
  const after = parseSpec(afterText, file);
  const ops = (doc) => {
    const m = new Map();
    for (const o of doc ? specOperations(doc) : []) m.set(o.operationId, { ...o, item: doc.paths[o.path], op: doc.paths[o.path][o.method], text: JSON.stringify(doc.paths[o.path][o.method]) + o.path + o.method });
    return m;
  };
  const b = ops(before);
  const a = ops(after);
  const reasons = {};
  const add = (id, list) => { if (list.length) reasons[id] = [...new Set([...(reasons[id] ?? []), ...list])]; };
  const removed = [...b.keys()].filter((k) => !a.has(k)).sort();
  for (const id of removed) {
    const x = b.get(id);
    const renamed = [...a.values()].find((y) => y.path === x.path && y.method === x.method && !b.has(y.operationId));
    add(id, [renamed ? `renamed to ${renamed.operationId}` : 'operation removed']);
  }
  const modified = [...a.keys()].filter((k) => b.has(k) && b.get(k).text !== a.get(k).text).sort();
  for (const id of modified) {
    const x = b.get(id);
    const y = a.get(id);
    if (x.path !== y.path || x.method !== y.method) add(id, [`moved from ${x.method.toUpperCase()} ${x.path} to ${y.method.toUpperCase()} ${y.path}`]);
    add(id, operationBreaks(before, x.item, x.op, after, y.item, y.op));
  }
  // Components shared by unchanged operation texts: a changed $ref target changes them too.
  for (const id of [...a.keys()].filter((k) => b.has(k) && !modified.includes(k))) {
    const x = b.get(id);
    const y = a.get(id);
    const brk = operationBreaks(before, x.item, x.op, after, y.item, y.op);
    if (brk.length) { modified.push(id); add(id, brk); }
  }
  return {
    added: [...a.keys()].filter((k) => !b.has(k)).sort(),
    removed,
    modified: modified.sort(),
    breaking: Object.keys(reasons).sort(),
    reasons,
    isSpec: !!(before || after),
  };
}

/** Resolve a relative import of `from` to repo paths it may name (with and without extensions or /index). */
function importTargets(from, spec) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  const stem = base.replace(/\.[cm]?[jt]sx?$/, '');
  return [stem, `${stem}/index`];
}

/** Test files that import a changed file (relative imports, one hop): the fallback when jest is not installed. */
export function staticRelatedTests(dir, files, changed) {
  const stems = new Set(changed.map((f) => f.replace(/\.[cm]?[jt]sx?$/, '')));
  const out = new Set(changed.filter((f) => TEST_FILE.test(f)));
  for (const t of files.filter((f) => TEST_FILE.test(f))) {
    const text = readText(dir, t);
    if (!text) continue;
    for (const m of text.matchAll(/(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"`](\.{1,2}\/[^'"`]+)['"`]/g)) {
      if (importTargets(t, m[1]).some((x) => stems.has(x))) { out.add(t); break; }
    }
  }
  return [...out].sort();
}

/**
 * `jest --listTests --findRelatedTests <files>` with the repo's own jest (never PATH): runTool's result, with `data`
 * the related test files relative to the repo. Shared by impact analyze and `affected` (lib/core/impact/affected.mjs).
 */
export function jestRelated(dir, code, { run, env } = {}) {
  const jest = resolveTool('jest', { repoDir: dir, allowPath: false });
  const r = runTool(jest, ['--listTests', '--findRelatedTests', ...code.map((f) => path.join(dir, f))], { cwd: dir, run, env, parse: (s) => s.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('/')) });
  return r.status === 'ran' ? { ...r, data: r.data.map((p) => path.relative(dir, p).split(path.sep).join('/')).sort() } : r;
}

/** Related tests of changed files in one repo: jest --listTests --findRelatedTests when installed, else the static scan. */
export function relatedTests(dir, files, changed, { run } = {}) {
  const code = changed.filter((f) => CODE_RE.test(f));
  if (!code.length) return { method: 'none (no code changed)', tests: [] };
  const r = jestRelated(dir, code, { run });
  if (r.status === 'ran') return { method: 'jest --listTests --findRelatedTests', tests: r.data, tool: { status: 'ran', via: r.via } };
  if (r.status === 'failed') return { method: 'static import scan', tests: staticRelatedTests(dir, files, code), tool: r };
  const vitest = !!files.find((f) => /(^|\/)vitest\.(config|workspace)\./.test(f));
  return { method: vitest ? 'static import scan (vitest related would run the tests)' : 'static import scan', tests: staticRelatedTests(dir, files, code) };
}

/**
 * `nx show projects --affected --base --head --json` with the repo's nx (no daemon: TOOL_ENV). Without a head, Nx
 * compares the base with the working tree (committed, uncommitted and untracked files).
 */
export function nxAffected(dir, base, head, { run, env } = {}) {
  const tool = resolveTool('nx', { repoDir: dir, allowPath: false });
  return runTool(tool, ['show', 'projects', '--affected', `--base=${base}`, ...(head ? [`--head=${head}`] : []), '--json'], { cwd: dir, run, env, parse: parseJsonOutput });
}

const pad = (n) => String(n).padStart(3, '0');

/**
 * Analyse a change. `repos`: [{ name, dir }] (workspace checkouts). `base`/`head`: git refs (both or neither).
 * `seed`: { touched: [{unit, why}], operations?: [operationId] } from the analyst when no code exists yet.
 * `engines`: an engine plan (lib/infra/engines planEngines) when the impact engine (codegraph) may add its
 * impact/affected set (ADR-029): engine items are tagged by source and never replace the script's; without it,
 * or with the engine off, the report is the script's alone with `analysis.engines: []`.
 * Returns an impact report (impact-report.schema.json) with `analysis` recording every tool's status.
 */
export function analyzeImpact({ repos, base, head, seed, systemMap, request, depth = 'small', run, git = gitRunner, engines = null, now = new Date() }) {
  const tools = [];
  const notes = [];
  const changed = {};
  const fileLists = new Map(repos.map((r) => [r.name, null]));
  const filesOf = (r) => fileLists.get(r.name) ?? (fileLists.set(r.name, listFiles(r.dir, { git })), fileLists.get(r.name));
  const opsChanged = new Set(seed?.operations ?? []);
  const breaking = new Set();
  const specUnits = new Map(); // operationId -> spec unit
  const touched = new Map();

  // 1. Changed files, and the OpenAPI operations they change.
  for (const r of repos) {
    if (base && head) {
      if (!hasRef(r.dir, base, git) || !hasRef(r.dir, head, git)) { notes.push(`${r.name}: ${base} or ${head} not found; repo not diffed`); continue; }
      const files = git(r.dir, ['diff', '--name-only', '--no-renames', '-z', `${base}...${head}`]).split('\0').filter(Boolean);
      if (!files.length) continue;
      changed[r.name] = files;
      for (const f of files) touched.set(`${r.name}:${f}`, { unit: `${r.name}:${f}`, why: 'changed between the base and the head' });
      for (const f of files.filter((x) => SPEC_NAME.test(x))) {
        const before = showAt(r.dir, base, f, git);
        const after = showAt(r.dir, head, f, git);
        const d = specDiff(before, after, f);
        if (!d.isSpec) continue;
        const ids = [...d.added, ...d.removed, ...d.modified];
        ids.forEach((id) => { opsChanged.add(id); specUnits.set(id, `${r.name}:${f}`); });
        d.breaking.forEach((id) => breaking.add(id));
        const brk = d.breaking.map((id) => `${id}: ${d.reasons[id].slice(0, 3).join('; ')}`);
        if (ids.length) touched.get(`${r.name}:${f}`).why = `OpenAPI operations changed: ${ids.join(', ')}${d.removed.length ? ` (removed: ${d.removed.join(', ')})` : ''}${brk.length ? `; breaking: ${brk.join(' | ')}` : ''}`;
      }
    }
  }
  for (const t of seed?.touched ?? []) if (!touched.has(t.unit)) touched.set(t.unit, { unit: t.unit, why: t.why });
  if (!touched.size) throw new Error('nothing to analyse: no changed files between the refs and no seed units (write artifacts/impact-seed.json, or pass --base and --head)');

  // 2. Generated client methods of the changed operations, and their call sites across the workspace.
  const methods = opsChanged.size ? clientMethods(repos.map((r) => ({ name: r.name, dir: r.dir, files: filesOf(r), packages: packagesOf(r) })), [...opsChanged]) : [];
  const refs = methods.length ? methodReferences(repos.map((r) => ({ name: r.name, dir: r.dir, files: filesOf(r) })), methods) : [];
  for (const id of opsChanged) {
    if (specUnits.has(id)) continue;
    // A seeded operation: its spec (from the system map's contracts) is touched too, so dependents hang off it.
    const spec = specUnitFor(id, systemMap);
    if (spec && !touched.has(spec)) touched.set(spec, { unit: spec, why: `the request changes operation ${id}` });
    specUnits.set(id, spec ?? [...touched.keys()][0]);
  }

  // 3. Related tests per repo of the touched and call-site files.
  const testsOf = new Map();
  const unitsByRepo = new Map();
  for (const u of [...touched.keys(), ...refs.map((x) => `${x.repo}:${x.file}`)]) {
    const repo = unitRepo(u);
    if (!repos.some((r) => r.name === repo) || /[*?]/.test(unitPath(u))) continue;
    unitsByRepo.set(repo, [...new Set([...(unitsByRepo.get(repo) ?? []), unitPath(u)])]);
  }
  for (const [repo, files] of unitsByRepo) {
    const r = repos.find((x) => x.name === repo);
    const all = filesOf(r);
    for (const f of files) {
      const rt = relatedTests(r.dir, all, [f], { run });
      testsOf.set(`${repo}:${f}`, rt.tests.map((t) => `${repo}:${t}`));
      if (!rt.method.startsWith('none') && !tools.some((t) => t.tool === 'related tests' && t.repo === repo)) tools.push({ tool: 'related tests', repo, status: rt.tool?.status === 'failed' ? 'failed' : 'ran', via: rt.method, ...(rt.tool?.reason ? { reason: rt.tool.reason } : {}) });
    }
  }

  // 4. Dependents: client methods, call sites, the dependency index, nx affected projects.
  const dependents = new Map();
  const addDep = (d) => { const k = `${d.unit}|${d.of}`; if (!dependents.has(k) && !touched.has(d.unit)) dependents.set(k, d); };
  for (const m of methods) {
    const of = specUnits.get(m.operationId);
    const brk = breaking.has(m.operationId);
    addDep({ unit: `${m.repo}:${m.file}#${m.method}`, of, via: 'contract', level: 'direct', risk: brk ? 'high' : 'medium', mayChange: true });
  }
  for (const x of refs) {
    const brk = breaking.has(x.operationId);
    addDep({ unit: `${x.repo}:${x.file}#${x.method}`, of: specUnits.get(x.operationId), via: 'contract', level: 'indirect', risk: brk ? 'high' : 'medium', ...(brk ? { mayChange: true } : {}), tests: testsOf.get(`${x.repo}:${x.file}`) ?? [] });
  }
  for (const e of systemMap?.dependencyIndex ?? []) {
    const of = [...touched.keys()].find((u) => unitsOverlap(u, e.unit));
    if (!of) continue;
    for (const d of e.dependents) addDep({ unit: d, of, via: e.kind ?? 'code', level: 'direct', risk: 'medium' });
  }
  for (const r of repos) {
    if (!(base && head && changed[r.name] && fs.existsSync(path.join(r.dir, 'nx.json')))) continue;
    const a = nxAffected(r.dir, base, head, { run });
    tools.push({ tool: 'nx show projects --affected', repo: r.name, status: a.status, ...(a.via ? { via: a.via } : {}), ...(a.reason ? { reason: a.reason } : {}) });
    if (a.status !== 'ran') continue;
    const projects = nxFacts(r.dir, filesOf(r))?.projects ?? [];
    const of = [...touched.keys()].find((u) => unitRepo(u) === r.name);
    for (const name of a.data) {
      const p = projects.find((x) => x.name === name);
      const u = `${r.name}:${p?.root ? `${p.root}/**` : '**'}`;
      if (p && [...touched.keys()].some((t) => unitsOverlap(t, u))) continue; // the project holds a changed file
      addDep({ unit: u, of, via: 'code', level: 'indirect', risk: 'low' });
    }
  }

  // 5. Flows of the system map through touched or dependent units.
  const deps = [...dependents.values()];
  const flowsAtRisk = [];
  for (const f of systemMap?.flows ?? []) {
    const paths = [...(f.entryPoints ?? []), ...f.paths];
    const hitT = [...touched.keys()].filter((u) => paths.some((p) => unitsOverlap(u, p)));
    const hitD = deps.filter((d) => paths.some((p) => unitsOverlap(d.unit, p)));
    if (!hitT.length && !hitD.length) continue;
    const risk = hitT.length || hitD.some((d) => d.risk === 'high') ? 'high' : 'medium';
    const via = hitT.length ? `touched ${hitT.slice(0, 3).join(', ')}` : `depends on ${hitD.slice(0, 3).map((d) => d.unit).join(', ')}`;
    flowsAtRisk.push({ id: f.id, name: f.name, why: `the flow passes through ${via}`, risk, tests: f.tests ?? [] });
  }

  // 6. Repos and gaps.
  const reposOut = new Map();
  for (const u of touched.keys()) reposOut.set(unitRepo(u), { name: unitRepo(u), reason: 'changed or touched by the request' });
  for (const d of deps.filter((x) => x.mayChange)) if (!reposOut.has(unitRepo(d.unit))) reposOut.set(unitRepo(d.unit), { name: unitRepo(d.unit), reason: `consumes changed operations through ${d.unit}` });
  for (const n of seed?.newRepos ?? []) reposOut.set(n, { name: n, reason: 'a repo the request creates', new: true });
  const gaps = [];
  const gap = (target, repo, description, suggestedTest) => gaps.push({ id: `TGAP-${pad(gaps.length + 1)}`, target, repo, description, ...(suggestedTest ? { suggestedTest } : {}) });
  const touchedOut = [...touched.values()].map((t) => ({ ...t, tests: testsOf.get(t.unit) ?? [] }));
  for (const t of touchedOut) {
    if (TEST_FILE.test(unitPath(t.unit)) || !CODE_RE.test(unitPath(t.unit)) || t.tests.length) continue;
    gap(t.unit, unitRepo(t.unit), `no test found that covers ${t.unit}`, `a unit test next to ${unitPath(t.unit)}`);
  }
  for (const d of deps.filter((x) => x.risk === 'high' && !(x.tests ?? []).length)) gap(d.unit, unitRepo(d.unit), `no test covers ${d.unit}, which depends on a breaking change`);
  for (const f of flowsAtRisk.filter((x) => !x.tests.length)) {
    const flow = systemMap.flows.find((x) => x.id === f.id);
    const repo = unitRepo([...(flow.entryPoints ?? []), ...flow.paths][0]);
    gap(f.id, repo, `no end-to-end or integration test covers flow ${f.id} (${f.name})`, 'an end-to-end test of the flow');
  }
  for (const g of gaps) if (!reposOut.has(g.repo)) reposOut.set(g.repo, { name: g.repo, reason: `regression test for ${g.id}` });

  // 7. The impact engine (ADR-029, ADR-030), after the script's chain so it never changes flows, repos or gaps:
  // its files, symbols and tests only add, tagged by source; jest's related tests win over the engine's.
  const jestRepos = new Set(tools.filter((t) => t.tool === 'related tests' && t.status === 'ran' && t.via?.startsWith('jest')).map((t) => t.repo));
  const eng = engines ? impactEngines(engines, { repos, changed, base, head, touched, deps, testsOf, jestRepos }) : null;
  const tagged = eng?.engines.some((e) => e.status === 'ran');
  const depsOut = [...deps.map((d) => (tagged ? { ...d, source: d.source ?? 'script' } : d)), ...(tagged ? eng.added : [])];

  const unavailable = tools.filter((t) => t.status !== 'ran');
  for (const t of unavailable) notes.push(`${t.tool}${t.repo ? ` (${t.repo})` : ''} ${t.status}: ${t.reason}`);
  return {
    version: 1, request: String(request || seed?.request || 'change between the refs').slice(0, 300), depth,
    touched: touchedOut, dependents: depsOut.map((d) => (d.tests ? d : { ...d, tests: [] })), flowsAtRisk,
    repos: [...reposOut.values()], gaps, ...(notes.length ? { notes } : {}),
    analysis: {
      generatedAt: now.toISOString(), ...(base ? { base } : {}), ...(head ? { head } : {}), seeded: !!seed,
      tools, engines: eng?.engines ?? [], ...(eng?.conflicts.length ? { engineConflicts: eng.conflicts } : {}), ...(tagged && eng.engineTests.length ? { engineTests: eng.engineTests } : {}),
      changedFiles: changed,
      operations: { changed: [...opsChanged].sort(), breaking: [...breaking].sort() },
      clientMethods: methods.map((m) => `${m.repo}:${m.file}#${m.method}`), references: refs.length,
    },
  };
}

function packagesOf(r) {
  return listFiles(r.dir).filter((f) => /(^|\/)package\.json$/.test(f)).map((f) => {
    try { return { path: f, name: JSON.parse(readText(r.dir, f) ?? '{}').name }; } catch { return { path: f }; }
  });
}

/** The spec file of a seeded operation, from the system map's contracts (owner and source). */
function specUnitFor(operationId, systemMap) {
  const c = (systemMap?.contracts ?? []).find((x) => (x.operations ?? []).includes(operationId) && x.source);
  return c ? `${c.owner}:${c.source}` : null;
}
