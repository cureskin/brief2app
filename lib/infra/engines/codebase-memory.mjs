// codebase-memory-mcp (DeusData/codebase-memory-mcp, MIT), the system-mapper engine (ADR-029, ADR-030). Pinned
// version only, the plugin-installed copy first (lib/infra/engines/install.mjs); it collects no telemetry. Used through its one-shot CLI (`codebase-memory-mcp cli <tool>
// --args-file <json>`), never as an MCP server and never registered in an agent config. Its graph store goes to
// the plugin data dir (CBM_CACHE_DIR = <data dir>/engines/codebase-memory-mcp/index); `persistence` stays off, so nothing is written into a repo.
// Cross-repo edges are derived data that a re-index drops, so every run indexes all onboarded repos, then runs
// the cross-repo pass over all of them together: one combined index, never a single-repo re-index. When that
// cannot be built, cross-repo links are dropped and `crossRepoEdges: unavailable` is recorded.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTool, spawnRunner, parseJsonOutput, PINNED, engineEnv, versionIn } from '../tools.mjs';
import { dirSize } from './codegraph.mjs';
import { pluginTool, INDEX_DIR } from './install.mjs';

export const ID = 'codebase-memory-mcp';
export const TIMEOUTS = Object.freeze({ version: 15000, index: 1800000, query: 120000 });
export const QUERIES = Object.freeze({
  crossLinks: 'MATCH (a)-[r:CROSS_HTTP_CALLS]->(b) RETURN a.name AS caller, a.file_path AS file, a.start_line AS line, a.project AS from_project, '
    + 'b.name AS target, b.file_path AS target_file, b.project AS to_project, r.target_project AS target_project, r.method AS method, r.url_path AS url_path LIMIT 5000',
  routes: 'MATCH (h)-[:HANDLES]->(r:Route) RETURN r.name AS route, r.method AS method, r.path AS path, h.name AS handler, h.file_path AS file, h.start_line AS line LIMIT 5000',
});
const METHOD_PATH = /^\s*(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ALL)\s+(\S+)/i;

const short = (r) => String(r.error || r.stderr || r.stdout || `exit ${r.code}`).trim().split('\n').slice(-2).join(' ').slice(0, 200);
const safe = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, '-');

/** Rows of a query_graph answer, whatever the envelope: { columns, rows: [[...]] }, { rows: [{...}] }, an array, or MCP content. */
export function rowsOf(data) {
  let d = data;
  if (d?.content?.[0]?.text) { try { d = parseJsonOutput(d.content[0].text); } catch { return []; } }
  if (d?.structuredContent) d = d.structuredContent;
  const cols = d?.columns;
  const rows = Array.isArray(d) ? d : d?.rows ?? d?.results ?? d?.data ?? [];
  return (Array.isArray(rows) ? rows : [])
    .map((r) => (Array.isArray(r) && Array.isArray(cols) ? Object.fromEntries(cols.map((c, i) => [String(c), r[i]])) : r))
    .filter((r) => r && typeof r === 'object' && !Array.isArray(r));
}

/** Method and path of a route row: its own fields, else parsed from the route name (`GET /api/orders`). */
export function routeOf(row) {
  const m = String(row.route ?? row.name ?? '').match(METHOD_PATH);
  const method = String(row.method || m?.[1] || '').toUpperCase();
  const p = row.path || row.url_path || m?.[2] || '';
  return method && p ? { method, path: String(p) } : null;
}

/** The binary: the plugin-installed copy in `<enginesDir>/<id>/<version>`, else the repo's node_modules/.bin, else PATH. */
export const defaultResolve = (enginesDir) => (repo) => (enginesDir && pluginTool(enginesDir, ID)) || resolveTool(ID, { repoDir: repo });

/** The Engine. `dataDir` is the engines dir (`<data dir>/engines`). Tests inject `run` (and may inject `resolve`). */
export function create({ run = spawnRunner, dataDir, resolve = defaultResolve(dataDir) } = {}) {
  let tool = null;
  const state = { names: new Map(), indexed: [], crossRepoEdges: 'unavailable' };
  const cacheDir = () => path.join(dataDir, ID, INDEX_DIR);
  const call = (name, args, timeout = TIMEOUTS.query) => {
    fs.mkdirSync(cacheDir(), { recursive: true });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-cbm-'));
    const file = path.join(tmp, 'args.json');
    fs.writeFileSync(file, JSON.stringify(args));
    try {
      const r = run(tool.cmd, [...tool.args, 'cli', '--quiet', name, '--args-file', file], { cwd: cacheDir(), timeout, env: engineEnv(ID, { CBM_CACHE_DIR: cacheDir() }) });
      if (r.error || r.code !== 0) return { error: short(r) };
      try { return { data: parseJsonOutput(r.stdout) }; } catch (err) { return { error: `unreadable output: ${String(err.message).slice(0, 120)}` }; }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
  const query = (project, q) => {
    const r = call('query_graph', { project, query: q, format: 'json' });
    return r.error ? [] : rowsOf(r.data);
  };
  const repoOf = (project) => [...state.names].find(([, n]) => n === project)?.[0] ?? null;

  return {
    id: ID,
    version: PINNED[ID],

    available({ repo } = {}) {
      const t = resolve(repo);
      if (t.unavailable) return { ok: false, found: false, reason: `not installed (${t.unavailable})` };
      const r = run(t.cmd, [...t.args, '--version'], { cwd: repo, env: engineEnv(ID), timeout: TIMEOUTS.version });
      const v = versionIn(r.stdout || r.stderr);
      if (r.error || r.code !== 0 || !v) return { ok: false, found: true, reason: `version check failed: ${short(r)}` };
      if (v !== PINNED[ID]) return { ok: false, found: true, version: v, reason: `version mismatch: found ${v}, pinned ${PINNED[ID]}` };
      tool = t;
      return { ok: true, found: true, version: v, via: t.via };
    },

    /**
     * One combined index: every repo (`index_repository`), then the cross-repo pass with each repo as the source
     * and all the others as targets. Returns { indexed, failed, crossRepoEdges: ran|unavailable, crossRepoReason?, indexBytes }.
     */
    index({ repos, project = 'project' }) {
      const failed = [];
      state.names = new Map(repos.map((r) => [r.name, `b2a-${safe(project)}-${safe(r.name)}`]));
      state.indexed = [];
      for (const r of repos) {
        const res = call('index_repository', { repo_path: path.resolve(r.dir), name: state.names.get(r.name) }, TIMEOUTS.index);
        if (res.error) failed.push({ repo: r.name, reason: res.error });
        else state.indexed.push(r.name);
      }
      let crossRepoReason = null;
      if (repos.length < 2) crossRepoReason = 'one repo: no cross-repo edges';
      else if (failed.length) crossRepoReason = `combined index incomplete (${failed.map((f) => f.repo).join(', ')} not indexed): cross-repo links dropped`;
      else {
        for (const r of repos) {
          const targets = repos.filter((x) => x !== r).map((x) => state.names.get(x.name));
          const res = call('index_repository', { repo_path: path.resolve(r.dir), name: state.names.get(r.name), mode: 'cross-repo-intelligence', target_projects: targets }, TIMEOUTS.index);
          if (res.error) { crossRepoReason = `cross-repo pass failed for ${r.name}: ${res.error}`; break; }
        }
      }
      state.crossRepoEdges = crossRepoReason ? 'unavailable' : 'ran';
      return { indexed: [...state.indexed], failed, crossRepoEdges: state.crossRepoEdges, ...(crossRepoReason ? { crossRepoReason } : {}), indexBytes: dirSize(cacheDir()) };
    },

    /**
     * Links and routes of the combined index: [{ kind: 'link', from, to, method, path, file, line }] (cross-repo
     * HTTP calls; only when the cross-repo pass ran) and [{ kind: 'route', repo, method, path, file, line, handler }].
     */
    links() {
      const routes = [];
      for (const repo of state.indexed) {
        for (const row of query(state.names.get(repo), QUERIES.routes)) {
          const rt = routeOf(row);
          if (!rt || !row.file) continue;
          routes.push({ kind: 'route', repo, ...rt, file: String(row.file), ...(Number.isInteger(row.line) && row.line > 0 ? { line: row.line } : {}), ...(row.handler ? { handler: String(row.handler) } : {}) });
        }
      }
      const links = [];
      if (state.crossRepoEdges === 'ran') {
        const seen = new Set();
        for (const repo of state.indexed) {
          for (const row of query(state.names.get(repo), QUERIES.crossLinks)) {
            const from = repoOf(row.from_project) ?? repo;
            const method = String(row.method ?? '').toUpperCase() || null;
            const p = row.url_path ?? null;
            let to = repoOf(row.target_project) ?? repoOf(row.to_project);
            if (!to && p) to = routes.find((r) => r.repo !== from && (!method || r.method === method) && r.path === p)?.repo ?? null;
            if (!to || to === from || !row.file) continue;
            const key = `${from}|${to}|${row.file}|${row.line}|${method}|${p}`;
            if (seen.has(key)) continue;
            seen.add(key);
            links.push({ kind: 'link', from, to, ...(method ? { method } : {}), ...(p ? { path: String(p) } : {}), file: String(row.file), ...(Number.isInteger(row.line) && row.line > 0 ? { line: row.line } : {}) });
          }
        }
      }
      return [...links, ...routes];
    },

  };
}
