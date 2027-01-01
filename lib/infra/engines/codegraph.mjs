// codegraph (colbymchenry/codegraph, MIT), the impact-analyst engine (ADR-029, ADR-030). Pinned version only, the
// plugin-installed copy first (lib/infra/engines/install.mjs), telemetry always off (CODEGRAPH_TELEMETRY=0,
// DO_NOT_TRACK=1), no update check and no daemon or watcher. codegraph keeps its index
// in `<project>/.codegraph/`, so it never runs in a repo: each repo is exported at the commit being analysed
// (`git archive`) into the plugin data dir (`<data dir>/engines/codegraph/index`) and indexed there; the repo's tree and git status are untouched. One
// export per repo is kept (the latest commit) and reused while the commit is the same.
// CLI calls (argument arrays, no shell, foreground, with timeouts): `version`, `init <dir> --yes --local-only`,
// `affected <files> --json --cross-tier`, `impact <symbol> --file <f> --depth 2 --json`,
// `query kind:route --json`, `callees|callers <route> --file <f> --json`.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolveTool, spawnRunner, parseJsonOutput, PINNED, engineEnv, versionIn } from '../tools.mjs';
import { pluginTool, INDEX_DIR } from './install.mjs';

export const ID = 'codegraph';
export const TIMEOUTS = Object.freeze({ version: 15000, index: 1800000, query: 120000 });
export const MAX_SYMBOLS = 20;
export const MAX_ROUTES = 60;
export const MAX_FILES = 400; // changed code files per repo passed as arguments (keeps the argument list short)
const CODE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const MARKER = '.b2a-indexed';

export function gitRunner(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

const short = (r) => String(r.error || r.stderr || r.stdout || `exit ${r.code}`).trim().split('\n').slice(-2).join(' ').slice(0, 200);
const safe = (s) => String(s).replace(/[^A-Za-z0-9_.-]/g, '-');
const hash = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Bytes under a directory (index size on disk). */
export function dirSize(dir) {
  let n = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) n += dirSize(p);
    else if (e.isFile()) { try { n += fs.statSync(p).size; } catch { /* gone */ } }
  }
  return n;
}

/** The repo's tree at `sha` as plain files in `target` (git archive + tar; no worktree, nothing written to the repo). */
export function exportTree(repoDir, sha, target, { git = gitRunner } = {}) {
  fs.mkdirSync(target, { recursive: true });
  const tar = `${target}.tar`;
  try {
    git(repoDir, ['archive', '--format=tar', '-o', tar, sha]);
    const r = spawnSync('tar', ['-xf', tar, '-C', target], { stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: TIMEOUTS.index });
    if (r.status !== 0) throw new Error(`tar: ${String(r.stderr || r.error?.message || `exit ${r.status}`).trim().slice(0, 200)}`);
  } finally {
    fs.rmSync(tar, { force: true });
  }
}

const DECL = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function\b|[A-Za-z_$][\w$]*\s*=>)/,
  /^\s*(?:(?:public|private|protected|static|async|override|readonly)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>()]*>)?\s*\([^)]*\)\s*(?::\s*[^{]+)?\{\s*$/,
];
const NOT_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'constructor', 'else', 'do', 'try', 'with']);

/** Declared name on a line of code, or null. */
export function declaredName(line) {
  for (const re of DECL) {
    const m = String(line).match(re);
    if (m && !NOT_NAMES.has(m[1])) return m[1];
  }
  return null;
}

/**
 * Symbols a diff changes: declarations on changed lines, and the enclosing declaration git names in each hunk
 * header. Returns [{ file, name }] (unique, at most MAX_SYMBOLS).
 */
export function changedSymbols(diffText) {
  const out = [];
  const seen = new Set();
  let file = null;
  let header = false;
  const add = (name) => {
    const k = `${file}|${name}`;
    if (!file || !name || seen.has(k) || !CODE_RE.test(file)) return;
    seen.add(k);
    out.push({ file, name });
  };
  for (const line of String(diffText).split('\n')) {
    if (line.startsWith('diff ')) { file = null; header = true; continue; }
    if (header && line.startsWith('+++ ')) { if (line.slice(4) !== '/dev/null') file = line.slice(4).replace(/^b\//, ''); continue; }
    if (header && line.startsWith('--- ')) { if (line.slice(4) !== '/dev/null') file = line.slice(4).replace(/^a\//, ''); continue; }
    if (line.startsWith('@@')) { header = false; add(declaredName(line.replace(/^@@[^@]*@@\s?/, ''))); continue; }
    if (header) continue;
    if (/^[+-]/.test(line)) add(declaredName(line.slice(1)));
  }
  return out.slice(0, MAX_SYMBOLS);
}

/** Rows of a codegraph JSON answer: `query` gives [{ node, score }], callers/callees give { callers|callees: [...] }. */
const nodesOf = (data) => (Array.isArray(data) ? data : []).map((x) => x?.node ?? x).filter((n) => n && typeof n === 'object' && n.name);

/** The binary: the plugin-installed copy in `<enginesDir>/<id>/<version>`, else the repo's node_modules/.bin, else PATH. */
export const defaultResolve = (enginesDir) => (repo) => (enginesDir && pluginTool(enginesDir, ID)) || resolveTool(ID, { repoDir: repo });

/**
 * The Engine. `dataDir` is the engines dir (`<data dir>/engines`). `resolve(repoDir)` finds the binary (see
 * defaultResolve; nothing is fetched here). Tests inject `run` (and may inject `resolve`).
 */
export function create({ run = spawnRunner, dataDir, git = gitRunner, resolve = defaultResolve(dataDir) } = {}) {
  let tool = null;
  const indexes = new Map(); // repo name -> export dir
  const env = engineEnv(ID);
  const exec = (args, opts = {}) => run(tool.cmd, [...tool.args, ...args], { timeout: TIMEOUTS.query, ...opts, env });
  const json = (args, opts) => {
    const r = exec(args, opts);
    if (r.error || r.code !== 0) return { error: short(r) };
    try { return { data: parseJsonOutput(r.stdout) }; } catch (err) { return { error: `unreadable output: ${String(err.message).slice(0, 120)}` }; }
  };
  return {
    id: ID,
    version: PINNED[ID],

    /** { ok, found, version?, via?, reason? }: found = a binary exists; ok = it is the pinned version. */
    available({ repo } = {}) {
      const t = resolve(repo);
      if (t.unavailable) return { ok: false, found: false, reason: `not installed (${t.unavailable})` };
      const r = run(t.cmd, [...t.args, 'version'], { cwd: repo, env, timeout: TIMEOUTS.version });
      const v = versionIn(r.stdout);
      if (r.error || r.code !== 0 || !v) return { ok: false, found: true, reason: `version check failed: ${short(r)}` };
      if (v !== PINNED[ID]) return { ok: false, found: true, version: v, reason: `version mismatch: found ${v}, pinned ${PINNED[ID]}` };
      tool = t;
      return { ok: true, found: true, version: v, via: t.via };
    },

    /** Export and index each repo at `ref` (default HEAD). Returns { indexed: [names], failed: [{ repo, reason }], indexBytes }. */
    index({ repos, dataDir: dir = dataDir }) {
      const root = path.join(dir, ID, INDEX_DIR);
      const out = { indexed: [], failed: [], indexBytes: 0 };
      for (const r of repos) {
        let target = null;
        try {
          const sha = git(r.dir, ['rev-parse', '--verify', '--quiet', `${r.ref ?? 'HEAD'}^{commit}`]).trim();
          const key = `${safe(r.name)}-${hash(path.resolve(r.dir)).slice(0, 8)}`;
          target = path.join(root, `${key}-${sha.slice(0, 12)}`);
          if (!fs.existsSync(path.join(target, MARKER))) {
            fs.mkdirSync(root, { recursive: true });
            for (const d of fs.readdirSync(root).filter((x) => x.startsWith(`${key}-`))) fs.rmSync(path.join(root, d), { recursive: true, force: true });
            exportTree(r.dir, sha, target, { git });
            const res = exec(['init', target, '--yes', '--local-only'], { cwd: target, timeout: TIMEOUTS.index });
            if (res.error || res.code !== 0) {
              fs.rmSync(target, { recursive: true, force: true });
              out.failed.push({ repo: r.name, reason: `codegraph init: ${short(res)}` });
              continue;
            }
            fs.writeFileSync(path.join(target, MARKER), `${sha}\n`);
          }
          indexes.set(r.name, target);
          out.indexed.push(r.name);
          out.indexBytes += dirSize(path.join(target, '.codegraph'));
        } catch (err) {
          if (target && !fs.existsSync(path.join(target, MARKER))) fs.rmSync(target, { recursive: true, force: true });
          out.failed.push({ repo: r.name, reason: String(err.stderr || err.message).trim().split('\n')[0].slice(0, 200) });
        }
      }
      return out;
    },

    /**
     * Impact of a diff in one indexed repo: tests (`affected --cross-tier`) and the symbols that depend on the
     * changed declarations (`impact --depth 2`). Returns { files: [{ path, of }], symbols: [{ path, symbol, line, of }],
     * tests: [{ path }], notes: [] }.
     */
    impact({ repo, dir, base, head, files }) {
      const target = indexes.get(repo);
      const out = { files: [], symbols: [], tests: [], notes: [] };
      if (!target) return out;
      const all = files.filter((f) => CODE_RE.test(f) && fs.existsSync(path.join(target, f)));
      if (!all.length) return out;
      const code = all.slice(0, MAX_FILES);
      if (all.length > code.length) out.notes.push(`${repo}: ${all.length} changed code files, the engine was given the first ${MAX_FILES}`);
      const a = json(['affected', ...code, '--json', '--cross-tier', '--path', target], { cwd: target });
      if (a.error) out.notes.push(`${repo}: codegraph affected failed: ${a.error}`);
      else out.tests = [...new Set(a.data?.affectedTests ?? [])].sort().map((p) => ({ path: p }));
      let diff = '';
      try { diff = git(dir, ['diff', '-U0', '--no-color', '--no-renames', `${base}...${head}`, '--', ...code]); } catch (err) { out.notes.push(`${repo}: git diff failed: ${String(err.message).slice(0, 120)}`); }
      for (const s of changedSymbols(diff)) {
        const r = json(['impact', s.name, '--file', s.file, '--depth', '2', '--json', '--path', target], { cwd: target });
        if (r.error) { out.notes.push(`${repo}: codegraph impact ${s.name} failed: ${r.error}`); continue; }
        for (const n of r.data?.affected ?? []) {
          if (!n?.filePath || !n.name || code.includes(n.filePath)) continue;
          out.symbols.push({ path: n.filePath, symbol: String(n.name), ...(n.startLine ? { line: n.startLine } : {}), of: s.file });
        }
      }
      out.files = [...new Map(out.symbols.map((s) => [s.path, { path: s.path, of: s.of }])).values()];
      return out;
    },

    /**
     * Router flows of one indexed repo (React Router, TanStack, Vue, Angular, SvelteKit, Expo): each route node,
     * the screen it references and the functions that navigate to it. Returns [{ repo, route, file, line,
     * screen: { name, file, line } | null, navigatedFrom: [{ name, file, line }] }].
     */
    flows({ repo }) {
      const target = indexes.get(repo);
      if (!target) return [];
      const q = json(['query', 'kind:route', '--limit', '500', '--json', '--path', target], { cwd: target });
      if (q.error) return [];
      const routes = nodesOf(q.data).filter((n) => n.kind === 'route' && n.filePath).slice(0, MAX_ROUTES);
      return routes.map((n) => {
        const ce = json(['callees', n.name, '--file', n.filePath, '--limit', '5', '--json', '--path', target], { cwd: target });
        const cr = json(['callers', n.name, '--file', n.filePath, '--limit', '20', '--json', '--path', target], { cwd: target });
        const callees = ce.data?.callees ?? [];
        const screen = callees.find((c) => (c.relationships ?? []).includes('references')) ?? callees[0] ?? null;
        const loc = (x) => ({ name: String(x.name), file: x.filePath, ...(x.startLine ? { line: x.startLine } : {}) });
        return {
          repo, route: String(n.name), file: n.filePath, ...(n.startLine ? { line: n.startLine } : {}),
          screen: screen?.filePath ? loc(screen) : null,
          navigatedFrom: (cr.data?.callers ?? []).filter((c) => c.filePath && (c.relationships ?? []).includes('navigates')).map(loc),
        };
      });
    },
  };
}
