// Onboarding step read-repos, script first: the facts of one repo parsed with no LLM. package.json scripts and
// dependencies, nx.json and project.json, jest/vitest/playwright configs, tsconfig, .github/workflows (job and
// check names), the lockfile, CLAUDE.md/AGENTS.md files, OpenAPI specs and a folder outline. `repoMap` is the
// deterministic part of the repo map; the repo-reader agent adds purpose, conventions, gaps and the test baseline.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadDep } from './deps.mjs';
import { sha256 } from './fsutil.mjs';

const SKIP_DIR = /(^|\/)(node_modules|\.git|dist|build|coverage|\.next|\.nx|\.turbo|out|tmp|vendor)(\/|$)/;
const MAX_FILE = 2 * 1024 * 1024;

function gitRunner(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

/** Repo files (relative, posix): `git ls-files` when the folder is a git checkout, else a walk. Build output skipped. */
export function listFiles(dir, { git = gitRunner } = {}) {
  let files;
  try {
    files = git(dir, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean);
  } catch {
    files = [];
    const walk = (d, rel) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (SKIP_DIR.test(r)) continue;
        if (e.isDirectory()) walk(path.join(d, e.name), r);
        else if (e.isFile()) files.push(r);
      }
    };
    walk(dir, '');
  }
  return [...new Set(files)].filter((f) => !SKIP_DIR.test(f)).sort();
}

export function readText(dir, rel) {
  try {
    const abs = path.join(dir, rel);
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    return fs.readFileSync(abs, 'utf8');
  } catch { return null; }
}

/** JSON with comments and trailing commas (tsconfig, some nx files). */
export function parseJsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

const json = (dir, rel) => {
  const t = readText(dir, rel);
  if (t === null) return null;
  try { return parseJsonc(t); } catch { return null; }
};

function yamlParse(text) {
  const YAML = loadDep('yaml');
  const doc = YAML.parseDocument(text, { schema: 'core', customTags: [], merge: false, maxAliasCount: 50, uniqueKeys: false });
  if (doc.errors.length) throw new Error(doc.errors[0].message);
  return doc.toJS({ maxAliasCount: 50 });
}

const LOCKFILES = [['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm'], ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['bun.lock', 'bun']];

const LANGS = { ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', py: 'Python', go: 'Go', java: 'Java', kt: 'Kotlin', rb: 'Ruby', rs: 'Rust', cs: 'C#', php: 'PHP', swift: 'Swift', dart: 'Dart', scala: 'Scala' };

const FRAMEWORKS = [['next', 'Next.js'], ['react', 'React'], ['vue', 'Vue'], ['@angular/core', 'Angular'], ['svelte', 'Svelte'], ['express', 'Express'], ['fastify', 'Fastify'], ['@nestjs/core', 'NestJS'], ['koa', 'Koa'], ['@hapi/hapi', 'hapi'], ['vite', 'Vite'], ['nx', 'Nx'], ['jest', 'Jest'], ['vitest', 'Vitest'], ['@playwright/test', 'Playwright'], ['cypress', 'Cypress'], ['storybook', 'Storybook'], ['mongoose', 'Mongoose'], ['@prisma/client', 'Prisma'], ['typeorm', 'TypeORM'], ['sequelize', 'Sequelize'], ['graphql', 'GraphQL']];

export const DATASTORE_DEPS = [['mongoose', 'mongodb'], ['mongodb', 'mongodb'], ['pg', 'postgres'], ['postgres', 'postgres'], ['@prisma/client', 'sql (prisma)'], ['mysql2', 'mysql'], ['ioredis', 'redis'], ['redis', 'redis'], ['@aws-sdk/client-dynamodb', 'dynamodb'], ['@aws-sdk/client-s3', 's3'], ['@google-cloud/storage', 'gcs'], ['@google-cloud/firestore', 'firestore'], ['@elastic/elasticsearch', 'elasticsearch']];
export const QUEUE_DEPS = [['bullmq', 'bullmq'], ['bull', 'bull'], ['amqplib', 'rabbitmq'], ['kafkajs', 'kafka'], ['@aws-sdk/client-sqs', 'sqs'], ['sqs-consumer', 'sqs'], ['@google-cloud/pubsub', 'pubsub'], ['nats', 'nats']];

const SCRIPT_KEYS = {
  lint: ['lint'], typecheck: ['typecheck', 'type-check', 'check-types', 'tsc'], unit: ['test:unit', 'unit', 'test'],
  integration: ['test:integration', 'test:int', 'integration'], e2e: ['test:e2e', 'e2e', 'playwright', 'cypress'],
  build: ['build'], start: ['start', 'dev', 'serve'], codegen: ['codegen', 'generate', 'gen', 'openapi'],
};

const runScript = (pm, s) => {
  if (pm === 'npm') return ['test', 'start'].includes(s) ? `npm ${s}` : `npm run ${s}`;
  if (pm === 'bun') return `bun run ${s}`;
  return `${pm} ${s}`;
};
const installCmd = { npm: 'npm ci', pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --frozen-lockfile', bun: 'bun install --frozen-lockfile' };

/** package.json files (root first), never inside node_modules. */
function packages(dir, files) {
  return files.filter((f) => /(^|\/)package\.json$/.test(f)).slice(0, 200).map((f) => {
    const p = json(dir, f) ?? {};
    return {
      path: f, ...(p.name ? { name: p.name } : {}), ...(p.private ? { private: true } : {}),
      ...(p.workspaces ? { workspaces: Array.isArray(p.workspaces) ? p.workspaces : p.workspaces.packages ?? [] } : {}),
      ...(p.packageManager ? { packageManager: p.packageManager } : {}), ...(p.engines?.node ? { node: p.engines.node } : {}),
      ...(p.jest ? { jest: true } : {}),
      scripts: p.scripts ?? {}, dependencies: p.dependencies ?? {}, devDependencies: p.devDependencies ?? {},
    };
  }).sort((a, b) => (a.path === 'package.json' ? -1 : b.path === 'package.json' ? 1 : a.path.localeCompare(b.path)));
}

/** Nx: nx.json and every project.json (or package.json with an "nx" key) with its targets. */
export function nxFacts(dir, files) {
  const nx = json(dir, 'nx.json');
  if (!nx) return null;
  const projects = [];
  for (const f of files.filter((x) => /(^|\/)project\.json$/.test(x))) {
    const p = json(dir, f);
    if (!p) continue;
    const root = path.posix.dirname(f) === '.' ? '' : path.posix.dirname(f);
    projects.push({
      name: p.name ?? path.posix.basename(root || dir), root, ...(p.projectType ? { projectType: p.projectType } : {}),
      ...(p.sourceRoot ? { sourceRoot: p.sourceRoot } : {}), tags: p.tags ?? [],
      targets: Object.fromEntries(Object.entries(p.targets ?? {}).map(([k, v]) => [k, v?.executor ?? v?.command ?? v?.options?.command ?? 'inferred'])),
    });
  }
  return {
    config: 'nx.json', targetDefaults: Object.keys(nx.targetDefaults ?? {}).sort(),
    plugins: (nx.plugins ?? []).map((p) => (typeof p === 'string' ? p : p.plugin)).filter(Boolean),
    ...(nx.defaultBase ? { defaultBase: nx.defaultBase } : {}), projects: projects.sort((a, b) => a.name.localeCompare(b.name)),
  };
}

function tsconfigs(dir, files) {
  return files.filter((f) => /(^|\/)tsconfig[^/]*\.json$/.test(f) && f.split('/').length <= 3).slice(0, 50).map((f) => {
    const t = json(dir, f) ?? {};
    const o = t.compilerOptions ?? {};
    return { path: f, ...(t.extends ? { extends: t.extends } : {}), ...(o.strict !== undefined ? { strict: o.strict } : {}), ...(o.target ? { target: o.target } : {}),
      ...(o.module ? { module: o.module } : {}), ...(o.paths ? { paths: Object.keys(o.paths) } : {}), ...(t.references ? { references: t.references.map((r) => r.path) } : {}) };
  });
}

const firstMatch = (text, re) => re.exec(text ?? '')?.[1];

function testConfigs(dir, files, pkgs) {
  const cfg = (re) => files.filter((f) => re.test(f) && !/(^|\/)node_modules\//.test(f));
  const jest = cfg(/(^|\/)jest\.config\.(js|cjs|mjs|ts|json)$/).map((p) => ({ path: p }));
  for (const p of pkgs.filter((x) => x.jest)) jest.push({ path: p.path, inPackageJson: true });
  const vitest = cfg(/(^|\/)vitest\.(config|workspace)\.(js|cjs|mjs|ts|mts)$/).map((p) => ({ path: p }));
  for (const p of cfg(/(^|\/)vite\.config\.(js|mjs|ts|mts)$/)) if (/\btest\s*:/.test(readText(dir, p) ?? '')) vitest.push({ path: p, inViteConfig: true });
  const playwright = cfg(/(^|\/)playwright\.config\.(js|cjs|mjs|ts)$/).map((p) => {
    const t = readText(dir, p);
    const testDir = firstMatch(t, /testDir\s*:\s*['"`]([^'"`]+)['"`]/);
    const baseURL = firstMatch(t, /baseURL\s*:\s*['"`]([^'"`]+)['"`]/);
    return { path: p, ...(testDir ? { testDir } : {}), ...(baseURL ? { baseURL } : {}) };
  });
  const cypress = cfg(/(^|\/)cypress\.config\.(js|cjs|mjs|ts)$/).map((p) => ({ path: p }));
  return { jest, vitest, playwright, cypress };
}

/** Workflows: name, triggers, and per job the check name GitHub shows, matrix, needs, run commands, environment. */
export function workflowFacts(dir, files) {
  const out = [];
  for (const f of files.filter((x) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(x))) {
    let w;
    try { w = yamlParse(readText(dir, f) ?? ''); } catch (err) { out.push({ path: f, error: String(err.message).split('\n')[0] }); continue; }
    if (!w || typeof w !== 'object') continue;
    const on = w.on ?? w.true; // YAML 1.1 parsers read `on` as true; core schema keeps "on"
    const triggers = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
    const jobs = Object.entries(w.jobs ?? {}).map(([id, j]) => {
      const steps = Array.isArray(j?.steps) ? j.steps : [];
      const needs = j?.needs ? [].concat(j.needs) : [];
      const env = typeof j?.environment === 'string' ? j.environment : j?.environment?.name;
      return {
        id, check: String(j?.name ?? id), ...(j?.strategy?.matrix ? { matrix: true } : {}), ...(needs.length ? { needs } : {}),
        ...(j?.if ? { if: String(j.if) } : {}), ...(env ? { environment: env } : {}), ...(j?.uses ? { uses: j.uses } : {}),
        runs: steps.filter((s) => typeof s?.run === 'string').map((s) => s.run.trim().split('\n')[0].slice(0, 200)),
        actions: steps.filter((s) => typeof s?.uses === 'string').map((s) => s.uses),
      };
    });
    const schedule = Array.isArray(on?.schedule) ? on.schedule.map((s) => s?.cron).filter(Boolean) : [];
    out.push({ path: f, ...(w.name ? { name: String(w.name) } : {}), on: triggers.map(String), ...(schedule.length ? { schedule } : {}), jobs });
  }
  return out;
}

/** A job that needs every other job of its workflow and runs always: the aggregate check that gates merges. */
const isAggregate = (wf, job) => wf.jobs.length > 2 && (job.needs?.length ?? 0) === wf.jobs.length - 1 && /always\(\)|!cancelled\(\)/.test(job.if ?? '');

function ports(dir, pkgs, files) {
  const found = new Map();
  const add = (port, source) => { const n = Number(port); if (n >= 1 && n <= 65535 && !found.has(n)) found.set(n, source); };
  for (const p of pkgs) for (const [k, v] of Object.entries(p.scripts)) for (const m of String(v).matchAll(/(?:--port[= ]|PORT=|\s-p\s)(\d{2,5})\b/g)) add(m[1], `${p.path} scripts.${k}`);
  for (const f of files.filter((x) => /(^|\/)(playwright|vite|vitest)\.config\.(js|cjs|mjs|ts|mts)$/.test(x))) {
    const t = readText(dir, f) ?? '';
    for (const m of t.matchAll(/(?:\bport\s*:\s*|localhost:)(\d{2,5})\b/g)) add(m[1], f);
  }
  return [...found].map(([port, source]) => ({ port, source })).sort((a, b) => a.port - b.port);
}

/** OpenAPI and Swagger specs: by name, or a YAML/JSON file under an openapi/swagger/api-spec folder with the key. */
export function openapiSpecs(dir, files) {
  const named = files.filter((f) => /\.(ya?ml|json)$/.test(f) && (/(^|\/)(openapi|swagger)[^/]*\.(ya?ml|json)$/i.test(f) || /(^|\/)(openapi|swagger|api-spec|specs?)\//i.test(f)));
  const out = [];
  for (const f of named.slice(0, 200)) {
    const doc = parseSpec(readText(dir, f), f);
    if (!doc) continue;
    out.push({ path: f, ...(doc.info?.title ? { title: String(doc.info.title) } : {}), ...(doc.info?.version ? { version: String(doc.info.version) } : {}),
      sha256: sha256(readText(dir, f)), operations: specOperations(doc) });
  }
  return out;
}

/** Parse an OpenAPI/Swagger document, or null when the text is not one. */
export function parseSpec(text, file = '') {
  if (!text) return null;
  let doc;
  try { doc = /\.json$/i.test(file) ? JSON.parse(text) : yamlParse(text); } catch { return null; }
  return doc && typeof doc === 'object' && (doc.openapi || doc.swagger) && doc.paths ? doc : null;
}

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

/** Operations of a spec: operationId (or METHOD path when it has none), method and path. */
export function specOperations(doc) {
  const ops = [];
  for (const [p, item] of Object.entries(doc?.paths ?? {})) {
    for (const m of METHODS) {
      const op = item?.[m];
      if (op && typeof op === 'object') ops.push({ operationId: op.operationId ?? `${m.toUpperCase()} ${p}`, method: m, path: p, ...(op.operationId ? {} : { noOperationId: true }) });
    }
  }
  return ops.sort((a, b) => a.operationId.localeCompare(b.operationId));
}

/** Folder outline to depth 2 with file counts and extensions, so the reader samples files per folder. */
function folders(files) {
  const map = new Map();
  for (const f of files) {
    const parts = f.split('/');
    for (let d = 1; d <= Math.min(2, parts.length - 1); d++) {
      const key = parts.slice(0, d).join('/');
      const e = map.get(key) ?? { path: key, files: 0, exts: {} };
      e.files++;
      const ext = path.posix.extname(f).slice(1) || '(none)';
      e.exts[ext] = (e.exts[ext] ?? 0) + 1;
      map.set(key, e);
    }
  }
  return [...map.values()].filter((e) => e.files >= 2).sort((a, b) => a.path.localeCompare(b.path)).slice(0, 150);
}

function remoteOf(dir, git) {
  try {
    const url = git(dir, ['remote', 'get-url', 'origin']).trim();
    return /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(\.git)?$/.exec(url)?.[1] ?? null;
  } catch { return null; }
}

function headOf(dir, git) {
  try { const c = git(dir, ['rev-parse', 'HEAD']).trim(); return /^[a-f0-9]{40}$/.test(c) ? c : null; } catch { return null; }
}

const allDeps = (pkgs) => Object.assign({}, ...pkgs.flatMap((p) => [p.devDependencies, p.dependencies]));

/**
 * The facts of one repo at its checkout (`dir`: the snapshot the readers inspect). `defaultBranch` comes from the
 * snapshot. Deterministic for a given commit except `generatedAt`.
 */
export function repoFacts(dir, { repo = path.basename(dir), defaultBranch, git = gitRunner, now = new Date() } = {}) {
  const files = listFiles(dir, { git });
  const pkgs = packages(dir, files);
  const root = pkgs.find((p) => p.path === 'package.json');
  const lock = LOCKFILES.find(([f]) => files.includes(f));
  const pm = lock?.[1] ?? (root?.packageManager ? root.packageManager.split('@')[0] : root ? 'npm' : null);
  const deps = allDeps(pkgs);
  const nx = nxFacts(dir, files);
  const tests = testConfigs(dir, files, pkgs);
  const workflows = workflowFacts(dir, files);
  const langCount = {};
  for (const f of files) { const l = LANGS[path.posix.extname(f).slice(1)]; if (l) langCount[l] = (langCount[l] ?? 0) + 1; }
  const languages = Object.entries(langCount).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([l]) => l);
  const frameworks = FRAMEWORKS.filter(([d]) => d in deps).map(([, n]) => n);
  const datastores = [...new Set(DATASTORE_DEPS.filter(([d]) => d in deps).map(([, k]) => k))];
  const queues = [...new Set(QUEUE_DEPS.filter(([d]) => d in deps).map(([, k]) => k))];
  const claudeMd = files.filter((f) => /(^|\/)CLAUDE\.md$/.test(f));
  const agentsMd = files.filter((f) => /(^|\/)AGENTS\.md$/.test(f));
  const claudeRules = files.filter((f) => /^\.claude\/rules\/.+\.md$/.test(f));
  const portList = ports(dir, pkgs, files);

  // The deterministic part of the repo map (repo-map.schema.json field names).
  const scripts = root?.scripts ?? {};
  const commands = {};
  if (pm && installCmd[pm] && lock) commands.install = installCmd[pm];
  for (const [key, names] of Object.entries(SCRIPT_KEYS)) {
    const s = names.find((n) => n in scripts);
    if (s) commands[key] = runScript(pm ?? 'npm', s);
  }
  const targets = new Set([...(nx?.targetDefaults ?? []), ...(nx?.projects ?? []).flatMap((p) => Object.keys(p.targets))]);
  for (const [key, target] of [['lint', 'lint'], ['typecheck', 'typecheck'], ['unit', 'test'], ['e2e', 'e2e'], ['build', 'build']]) {
    if (!commands[key] && targets.has(target)) commands[key] = `npx nx run-many -t ${target}`;
  }
  const affectedTests = [];
  if (nx) {
    for (const [kind, target] of [['lint', 'lint'], ['typecheck', 'typecheck'], ['unit', 'test'], ['e2e', 'e2e']]) {
      if (targets.has(target) || nx.plugins.length) affectedTests.push({ kind, command: `npx nx affected -t ${target}`, note: 'from nx.json; runs the target only for projects the change affects' });
    }
  }
  if ('jest' in deps || tests.jest.length) affectedTests.push({ kind: 'unit', command: 'npx jest --findRelatedTests {files}' });
  if ('vitest' in deps || tests.vitest.length) affectedTests.push({ kind: 'unit', command: 'npx vitest related --run {files}' });
  if ('eslint' in deps) affectedTests.push({ kind: 'lint', command: 'npx eslint {files}' });
  if ('typescript' in deps && files.includes('tsconfig.json') && !affectedTests.some((a) => a.kind === 'typecheck')) affectedTests.push({ kind: 'typecheck', command: 'npx tsc --noEmit -p tsconfig.json', note: 'whole project; tsc has no per-file mode' });
  const ciChecks = workflows.flatMap((wf) => (wf.jobs ?? []).map((j) => ({
    name: j.check, workflow: wf.path, ...(isAggregate(wf, j) ? { aggregate: true } : {}),
  })));
  const node = root?.node ?? (readText(dir, '.nvmrc')?.trim() || null);
  const buildTool = nx ? 'nx' : files.includes('turbo.json') ? 'turbo' : 'vite' in deps ? 'vite' : 'webpack' in deps ? 'webpack' : 'typescript' in deps ? 'tsc' : null;
  const remote = remoteOf(dir, git);
  const repoMap = {
    repo, ...(remote ? { remote } : {}), ...(defaultBranch ? { defaultBranch } : {}),
    stack: { languages: languages.length ? languages : ['unknown'], ...(frameworks.length ? { frameworks } : {}), ...(node ? { runtime: `node ${node}` } : {}),
      ...(pm ? { packageManager: pm } : {}), ...(buildTool ? { buildTool } : {}), ...(datastores.length ? { datastores } : {}) },
    commands, affectedTests, ciChecks, ...(portList.length ? { ports: portList.map((p) => ({ port: p.port, service: p.source })) } : {}),
    claudeMd,
  };
  return {
    version: 1, repo, commit: headOf(dir, git), generatedAt: now.toISOString(),
    lockfile: lock ? { file: lock[0], type: lock[1] } : null, packageManager: pm,
    packages: pkgs, nx, typescript: tsconfigs(dir, files), tests, workflows,
    claudeMd, agentsMd, claudeRules, ports: portList, languages, frameworks, datastores, queues,
    openapi: openapiSpecs(dir, files), folders: folders(files), fileCount: files.length, repoMap,
  };
}
