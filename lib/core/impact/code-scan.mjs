// Code scans for the system index, with no new dependency of the plugin:
// - the module import graph: the TypeScript compiler API (the `typescript` package of the target repo, when its
//   node_modules has it) resolves imports with the repo's tsconfig (paths, baseUrl, extensions); without it, a
//   static scan resolves relative imports against the repo's files;
// - ast-grep (optional, only when the repo or PATH has it): Express routes, Mongo collection names and Redis key
//   prefixes. Without ast-grep these stay empty and nothing else changes.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import YAML from 'yaml';
import { readText } from '../project/repo-facts.mjs';
import { runTool, parseJsonOutput } from '../../infra/tools.mjs';

const CODE_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const DTS_RE = /\.d\.[cm]?ts$/;
const TEST_RE = /(^|\/)(__tests__|tests?|e2e|spec)\/|\.(test|spec|e2e)\.[cm]?[jt]sx?$/;
const EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const IMPORT_RE = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"`]([^'"`]+)['"`]/g;

/** The target repo's own `typescript` package (never the plugin's, never a parent folder's), or null. */
export function loadTypeScript(dir) {
  if (!fs.existsSync(path.join(dir, 'node_modules', 'typescript', 'package.json'))) return null;
  try {
    return createRequire(path.join(dir, 'package.json'))('typescript');
  } catch {
    return null;
  }
}

/** A relative import of `from` resolved against the repo's files (extensions, /index, `.js` naming a `.ts`). */
export function resolveStatic(from, spec, fileSet) {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  const stem = base.replace(/\.[cm]?[jt]sx?$/, '');
  return [base, ...EXTS.map((e) => stem + e), ...EXTS.map((e) => `${base}/index${e}`)].find((c) => fileSet.has(c)) ?? null;
}

/** A resolver backed by the TypeScript compiler API and the repo's tsconfig.json (when present). */
function tsResolver(ts, dir, fileSet) {
  const cfgFile = path.join(dir, 'tsconfig.json');
  let options = { allowJs: true, moduleResolution: ts.ModuleResolutionKind?.Node10 ?? ts.ModuleResolutionKind?.NodeJs };
  if (fs.existsSync(cfgFile)) {
    const cfg = ts.readConfigFile(cfgFile, ts.sys.readFile);
    options = { ...ts.parseJsonConfigFileContent(cfg.config ?? {}, ts.sys, dir).options, allowJs: true };
  }
  return {
    specs: (text) => ts.preProcessFile(text, true, true).importedFiles.map((x) => x.fileName),
    resolve: (from, spec) => {
      const r = ts.resolveModuleName(spec, path.join(dir, from), options, ts.sys).resolvedModule;
      if (!r || r.isExternalLibraryImport) return null;
      const rel = path.relative(dir, r.resolvedFileName).split(path.sep).join('/');
      return fileSet.has(rel) ? rel : null;
    },
  };
}

/**
 * The module import graph of one repo: per module, the modules that import it. `ts`: a TypeScript module (default:
 * the repo's own, see loadTypeScript). Returns { via, modules, dependents, reason? }.
 */
export function importGraph(dir, files, { ts = loadTypeScript(dir) } = {}) {
  const code = files.filter((f) => CODE_RE.test(f) && !DTS_RE.test(f) && !f.includes('node_modules/'));
  const fileSet = new Set(files);
  const staticScan = { specs: (text) => [...text.matchAll(IMPORT_RE)].map((m) => m[1]), resolve: (from, spec) => resolveStatic(from, spec, fileSet) };
  const scan = (r) => {
    const dependents = new Map();
    for (const f of code) {
      const text = readText(dir, f);
      if (!text) continue;
      for (const spec of new Set(r.specs(text))) {
        const target = r.resolve(f, spec);
        if (target && target !== f) dependents.set(target, [...(dependents.get(target) ?? []), f]);
      }
    }
    return Object.fromEntries([...dependents].sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => [k, [...new Set(v)].sort()]));
  };
  if (ts) {
    try {
      return { via: 'typescript compiler API', modules: code.length, dependents: scan(tsResolver(ts, dir, fileSet)) };
    } catch (err) {
      return { via: 'static import scan', modules: code.length, dependents: scan(staticScan), reason: `typescript compiler API failed: ${String(err.message).slice(0, 200)}` };
    }
  }
  return { via: 'static import scan', modules: code.length, dependents: scan(staticScan) };
}

const HTTP_METHODS = 'get|post|put|patch|delete|all|options|head';
const REDIS_COMMANDS = 'get|set|setex|setnx|getset|del|unlink|exists|expire|ttl|incr|incrby|decr|decrby|hget|hset|hsetnx|hmset|hmget|hgetall|hdel|hincrby|lpush|rpush|lpop|rpop|lrange|sadd|srem|smembers|sismember|zadd|zrem|zrange|zrangebyscore|zscore|mget|mset|publish|subscribe';

/** ast-grep inline rules (one per language): Express routes, Mongo collections, Redis keys. */
export function astGrepRules() {
  const rules = [
    ['route', { pattern: '$APP.$M($PATH, $$$REST)' }, { M: { regex: `^(${HTTP_METHODS})$` }, PATH: { regex: '^[\'"`]/' } }],
    ['collection', { any: [{ pattern: '$X.model($NAME, $$$REST)' }, { pattern: 'model($NAME, $$$REST)' }, { pattern: '$X.collection($NAME)' }] }, { NAME: { regex: '^[\'"`][A-Za-z0-9_.-]+[\'"`]$' } }],
    ['redis', { pattern: '$R.$M($KEY, $$$REST)' }, { M: { regex: `^(${REDIS_COMMANDS})$` }, KEY: { regex: '^[\'"`][^\'"`/\\s]*:' } }],
  ];
  return ['TypeScript', 'Tsx', 'JavaScript'].flatMap((language) => rules.map(([id, rule, constraints]) => YAML.stringify({ id: `${id}-${language}`, language, rule, constraints }))).join('---\n');
}

const unquote = (s) => String(s ?? '').trim().replace(/^['"`]|['"`]$/g, '');
const firstString = (text) => /['"`]([^'"`]*)['"`]/.exec(text)?.[1];

/** The key prefix of a Redis key: up to the last `:` before any interpolation (`user:${id}` -> `user:`). */
export function redisPrefix(key) {
  const head = String(key).split('${')[0];
  return head.slice(0, head.lastIndexOf(':') + 1);
}

/**
 * Express routes, Mongo collection names and Redis key prefixes of one repo through ast-grep (`tool` from
 * resolveAstGrep). Returns runTool's { status, via?, reason?, data?: { routes, collections, redisPrefixes } }.
 */
export function astGrepFacts(dir, { tool, run } = {}) {
  const r = runTool(tool, ['scan', '--inline-rules', astGrepRules(), '--json=compact', '.'], { cwd: dir, run, okCodes: [0, 1], parse: (s) => (s.trim() ? parseJsonOutput(s) : []) });
  if (r.status !== 'ran') return r;
  const routes = new Map();
  const collections = new Set();
  const prefixes = new Set();
  for (const m of Array.isArray(r.data) ? r.data : []) {
    const file = (path.isAbsolute(m.file ?? '') ? path.relative(dir, m.file) : String(m.file ?? '')).split(path.sep).join('/').replace(/^\.\//, '');
    if (!CODE_RE.test(file) || DTS_RE.test(file) || TEST_RE.test(file) || file.includes('node_modules/')) continue;
    const mv = (k) => m.metaVariables?.single?.[k]?.text;
    const rule = String(m.ruleId ?? '').split('-')[0];
    const line = (m.range?.start?.line ?? 0) + 1;
    if (rule === 'route') {
      const method = (mv('M') ?? /\.(\w+)\s*\(/.exec(m.text ?? '')?.[1] ?? '').toUpperCase();
      const p = mv('PATH') !== undefined ? unquote(mv('PATH')) : firstString(m.text ?? '');
      if (method && p?.startsWith('/')) routes.set(`${method} ${p} ${file}`, { method, path: p, file, line });
    } else if (rule === 'collection') {
      const name = mv('NAME') !== undefined ? unquote(mv('NAME')) : firstString(m.text ?? '');
      if (name) collections.add(name);
    } else if (rule === 'redis') {
      const prefix = redisPrefix(mv('KEY') !== undefined ? unquote(mv('KEY')) : firstString(m.text ?? '') ?? '');
      if (prefix) prefixes.add(prefix);
    }
  }
  const sortedRoutes = [...routes.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method) || a.file.localeCompare(b.file));
  return { ...r, data: { routes: sortedRoutes, collections: [...collections].sort(), redisPrefixes: [...prefixes].sort() } };
}
