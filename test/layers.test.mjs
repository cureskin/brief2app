// The layer rule of lib/ (docs/ADAPTERS.md, ADR-040), checked from the import graph:
//   cli      -> core, policy, hosts, infra, util
//   hosts/X  -> core, policy, util, the shared host files (never cli, never another host)
//   policy   -> core, util
//   core     -> util
//   infra    -> util
//   bin/, hooks/scripts/, opencode/ -> one entry of cli or of their host
// Some modules still break it: each is listed below with its reason and matched per edge, so a new violation fails
// and a listed one that no longer occurs fails too (the list only shrinks). The test prints it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './helpers.mjs';

const ROOTS = ['lib', 'bin', 'hooks', 'opencode', 'workflows'];
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"\n]*)\1/g;

const ALLOWED = {
  cli: ['cli', 'core', 'policy', 'hosts', 'infra', 'util'],
  core: ['core', 'util'],
  policy: ['policy', 'core', 'util'],
  infra: ['infra', 'util'],
  hosts: ['hosts', 'core', 'policy', 'util'],
  util: ['util'],
  entry: ['cli', 'hosts'],
};

function layerOf(rel) {
  const [top, second] = rel.split('/');
  if (top !== 'lib') return 'entry';
  if (second === 'hosts') return rel.split('/').length > 3 ? `hosts:${rel.split('/')[2]}` : 'hosts';
  return ALLOWED[second] ? second : 'other';
}
const kindOf = (layer) => layer.split(':')[0];

function walk(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : walk(rel);
    return /\.(mjs|js)$/.test(e.name) ? [rel] : [];
  });
}

function edges() {
  const out = [];
  for (const file of ROOTS.flatMap(walk)) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const m of text.matchAll(SPEC)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), m[2]));
      if (ROOTS.some((r) => target.startsWith(`${r}/`))) out.push({ from: file, to: target });
    }
  }
  return out;
}

function violates({ from, to }) {
  const a = layerOf(from);
  const b = layerOf(to);
  if (kindOf(a) === 'entry') {
    const ok = to === 'lib/cli/main.mjs' || /^lib\/hosts\/(claude-code\/hook-shim|opencode\/(plugin|package))\.mjs$/.test(to) || /^lib\/(core|hosts|util|infra)\//.test(to) && /install-deps/.test(from);
    return ok ? null : 'an entry point imports only cli/main or its host shim';
  }
  if (a === b) return null;
  if (kindOf(a) === 'hosts' && kindOf(b) === 'hosts') return a.startsWith('hosts:') && b.startsWith('hosts:') && a !== b && !/shared|neutral/.test(b) ? 'a host adapter never imports another host' : null;
  const layers = ALLOWED[kindOf(a)];
  return layers && !layers.includes(kindOf(b)) ? `${kindOf(a)} must not import ${kindOf(b)}` : null;
}

// file -> modules it may import against the rule, with why. Shrink this list; never add to it without a reason.
const KNOWN = [
  { from: /^lib\/core\//, to: /^lib\/hosts\/index\.mjs$/, reason: 'core modules ask the active host adapter (runtime()); they move to ctx.host' },
  { from: /^lib\/core\//, to: /^lib\/hosts\/(?!index)/, reason: 'cost and profile modules name a host file; the host passes it in' },
  { from: /^lib\/core\//, to: /^lib\/infra\//, reason: 'engines and deps install are called from core flows; they become ports' },
  { from: /^lib\/core\//, to: /^lib\/(cli|policy)\//, reason: 'improve and setup flows call a helper that sits in a higher layer' },
  { from: /^lib\/policy\//, to: /^lib\/(hosts|infra)\//, reason: 'the lessons rule reads the profile folders of every host; checkCommand keeps a real-exec default for direct callers' },
  { from: /^lib\/hosts\//, to: /^lib\/(infra|cli)\//, reason: 'the opencode plugin installs its dependencies; the claude hook shim runs the default git/gh exec' },
  { from: /^lib\/infra\//, to: /^lib\/(core|hosts)\//, reason: 'engine installers read config and the host data dirs' },
  { from: /^lib\/util\/(validate|frontmatter)\.mjs$/, to: /^lib\/core\/setup\/deps\.mjs$/, reason: 'ajv and yaml are loaded through the dependency resolver; it moves to util with PLUGIN_ROOT' },
  { from: /^lib\/hosts\/(claude-code\/mirror|opencode\/(plugin|skills))\.mjs$/, to: /^lib\/hosts\/(claude-code|opencode)\//, reason: 'the mirror converts between the two hosts; the opencode plugin reuses the hook shim through the hook-shaped bridge (toGuardInput); skills reads the Claude plugin layout' },
];

test('every import follows the layer rule, or is a known exception that still occurs', () => {
  const found = edges().map((e) => ({ ...e, why: violates(e) })).filter((e) => e.why);
  const unlisted = found.filter((e) => !KNOWN.some((k) => k.from.test(e.from) && k.to.test(e.to)));
  assert.deepEqual(unlisted.map((e) => `${e.from} -> ${e.to}: ${e.why}`), []);
  const stale = KNOWN.filter((k) => !found.some((e) => k.from.test(e.from) && k.to.test(e.to)));
  assert.deepEqual(stale.map((k) => `${k.from} -> ${k.to}: ${k.reason}`), []);
  process.stdout.write(`# layer exceptions: ${found.length} imports in ${new Set(found.map((e) => e.from)).size} files\n`);
});

test('the layer of a path is decided by its folder', () => {
  assert.equal(layerOf('lib/core/run/state.mjs'), 'core');
  assert.equal(layerOf('lib/hosts/claude-code/adapter.mjs'), 'hosts:claude-code');
  assert.equal(layerOf('lib/hosts/index.mjs'), 'hosts');
  assert.equal(layerOf('hooks/scripts/git-guard.mjs'), 'entry');
  assert.equal(violates({ from: 'lib/hosts/opencode/x.mjs', to: 'lib/hosts/claude-code/y.mjs' }), 'a host adapter never imports another host');
  assert.equal(violates({ from: 'lib/core/a.mjs', to: 'lib/cli/b.mjs' }), 'core must not import cli');
  assert.equal(violates({ from: 'bin/brief2app.mjs', to: 'lib/cli/main.mjs' }), null);
});
