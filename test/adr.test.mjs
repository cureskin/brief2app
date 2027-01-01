// ADRs as MADR 4.0 Markdown with `paths`, the folder index.md, and the file-to-decision lookup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, write, cli, ROOT } from './helpers.mjs';
import { writeAdr } from './onboard-helpers.mjs';
import * as adr from '../lib/core/project/adr.mjs';

test('the MADR 4.0 template is a valid brief2app ADR', (t) => {
  const dir = path.join(tmpProject(t), 'adr');
  write(path.join(dir, '0001-template.md'), fs.readFileSync(path.join(ROOT, adr.TEMPLATE), 'utf8'));
  adr.writeIndex(dir);
  assert.deepEqual(adr.checkAdrDir(dir), []);
  assert.match(adr.checkAdrDir(dir, { source: 'recorded-from-code' })[0], /an onboarding ADR has source "recorded-from-code"/);
});

test('frontmatter, index and checks', (t) => {
  const root = tmpProject(t);
  const P = path.join(root, 'p');
  assert.throws(() => adr.parseFrontmatter('# no frontmatter', 'x.md'), /missing YAML frontmatter/);
  assert.throws(() => adr.parseFrontmatter('---\na: [\n---\n', 'x.md'), /frontmatter YAML error/);
  assert.throws(() => adr.parseFrontmatter('---\n- a\n---\n', 'x.md'), /must be a mapping/);
  assert.deepEqual(adr.parseFrontmatter('---\n---\nbody').data, {});
  writeAdr(P);
  writeAdr(P, { id: 'ADR-0002', file: '0002-orders-owned-by-api.md', paths: ['api:src/orders/**', 'web:src/checkout/*.tsx'] });
  const idx = fs.readFileSync(path.join(P, 'adr', 'index.md'), 'utf8');
  assert.match(idx, /^---\ntype: index\n/);
  assert.match(idx, /\| \[ADR-0002\]\(0002-orders-owned-by-api.md\) \| Sessions in Redis \| accepted \| 2026-12-26 \| `api:src\/orders\/\*\*`, `web:src\/checkout\/\*.tsx` \|/);
  assert.deepEqual(adr.checkAdrDir(path.join(P, 'adr'), { source: 'recorded-from-code' }), []);
  write(path.join(P, 'adr', 'notes.md'), 'x');
  assert.match(adr.readAdrs(path.join(P, 'adr')).errors[0], /ADR files are named NNNN-short-title.md/);
  assert.throws(() => adr.writeIndex(path.join(P, 'adr')), /cannot index/);
  fs.rmSync(path.join(P, 'adr', 'notes.md'));
  fs.rmSync(path.join(P, 'adr', 'index.md'));
  assert.match(adr.checkAdrDir(path.join(P, 'adr')).join('\n'), /index.md missing/);
  assert.deepEqual(adr.readAdrs(path.join(root, 'none')), { adrs: [], errors: [] });
});

test('adrsForFiles: repo-qualified and plain paths, globs on both sides, inactive ADRs, run JSON ADRs', (t) => {
  const root = tmpProject(t);
  const P = path.join(root, 'p');
  writeAdr(P);
  writeAdr(P, { id: 'ADR-0002', file: '0002-orders.md', paths: ['api:src/orders/**'] });
  const old = path.join(P, 'adr', '0003-old.md');
  write(old, fs.readFileSync(path.join(P, 'adr', '0002-orders.md'), 'utf8').replace('id: ADR-0002', 'id: ADR-0003').replace('status: accepted', 'status: superseded by ADR-0002'));
  const repoAdrs = path.join(root, 'api', 'docs', 'adr');
  write(path.join(repoAdrs, '0001-money.md'), fs.readFileSync(path.join(P, 'adr', '0001-sessions-in-redis.md'), 'utf8').replace('["api:src/auth/**"]', '["src/lib/money.ts"]'));
  write(path.join(repoAdrs, 'adr-007.json'), JSON.stringify({ id: 'ADR-007', title: 'Run decision', status: 'accepted', paths: ['src/lib/**'] }));
  write(path.join(repoAdrs, 'adr-008.json'), '{');
  const dirs = [path.join(P, 'adr'), repoAdrs];
  const ids = (r) => r.adrs.map((a) => a.id);
  assert.deepEqual(ids(adr.adrsForFiles(dirs, ['src/orders/service.ts'], { repo: 'api' })), ['ADR-0002']);
  assert.deepEqual(ids(adr.adrsForFiles(dirs, ['api:src/orders/**'])), ['ADR-0002']);
  assert.deepEqual(ids(adr.adrsForFiles(dirs, ['src/orders/service.ts'], { repo: 'web' })), []);
  assert.deepEqual(ids(adr.adrsForFiles(dirs, ['src/orders/service.ts'])), []); // repo-qualified paths need a repo
  assert.deepEqual(ids(adr.adrsForFiles(dirs, ['src/orders/service.ts'], { repo: 'api', all: true })), ['ADR-0002', 'ADR-0003']);
  const lib = adr.adrsForFiles(dirs, ['src/lib/**'], { repo: 'api' });
  assert.deepEqual(ids(lib), ['ADR-0001', 'ADR-007']);
  assert.deepEqual(lib.adrs[0].matched, [{ path: 'src/lib/money.ts', file: 'src/lib/**' }]);
  assert.match(lib.errors[0], /adr-008.json/);
});

test('CLI: adr index, check and for-files', (t) => {
  const root = tmpProject(t);
  const P = path.join(root, 'p');
  writeAdr(P);
  fs.rmSync(path.join(P, 'adr', 'index.md'));
  assert.equal(cli(root, ['adr', 'check', 'p/adr']).code, 1);
  const idx = cli(root, ['adr', 'index', 'p/adr']);
  assert.deepEqual([idx.code, idx.json.adrs], [0, 1]);
  assert.match(idx.json.template, /templates\/adr\/madr-4.0.md$/);
  assert.equal(cli(root, ['adr', 'check', 'p/adr', '--source', 'recorded-from-code']).json.valid, true);
  const hit = cli(root, ['adr', 'for-files', '--dir', 'p/adr', '--repo', 'api', 'src/auth/session.ts']);
  assert.deepEqual(hit.json.adrs.map((a) => a.id), ['ADR-0001']);
  assert.match(cli(root, ['adr', 'for-files', 'src/a.ts']).stderr, /usage/);
  assert.match(cli(root, ['adr', 'index']).stderr, /usage/);
  assert.match(cli(root, ['adr', 'nope']).stderr, /usage/);
});
