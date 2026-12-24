import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { reservePort, releasePort, readReservations, preferredPort, portIsFree, PORT_DEFAULTS } from '../lib/ports.mjs';
import { tmpProject, cli, FIX } from './helpers.mjs';

const tmpFile = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-ports-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'ports.json');
};
const allFree = async () => true;

test('preferredPort is stable per task and inside the range', () => {
  const p = preferredPort('T1.87c');
  assert.equal(p, preferredPort('T1.87c'));
  assert.ok(p >= PORT_DEFAULTS.base && p < PORT_DEFAULTS.base + PORT_DEFAULTS.span);
  assert.equal(preferredPort('x', { base: 5000, span: 1 }), 5000);
});

test('reservePort is idempotent per task and never hands one port to two tasks', async (t) => {
  const file = tmpFile(t);
  const a = await reservePort(file, 'T1.a', { isFree: allFree, base: 4300, span: 2 });
  const again = await reservePort(file, 'T1.a', { isFree: allFree, base: 4300, span: 2 });
  assert.deepEqual([again.port, again.reused], [a.port, true]);
  const b = await reservePort(file, 'T1.b', { isFree: allFree, base: 4300, span: 2 });
  assert.notEqual(b.port, a.port);
  await assert.rejects(reservePort(file, 'T1.c', { isFree: allFree, base: 4300, span: 2 }), /No free port/);
});

test('reservePort skips avoided ports and ports something already listens on', async (t) => {
  const file = tmpFile(t);
  const first = preferredPort('T1.z', { base: 6000, span: 3 });
  const r = await reservePort(file, 'T1.z', { base: 6000, span: 3, avoid: [first], isFree: async (p) => p !== 6000 + ((first - 6000 + 1) % 3) });
  assert.equal(r.port, 6000 + ((first - 6000 + 2) % 3));
});

test('parallel reservations get distinct ports (file lock)', async (t) => {
  const file = tmpFile(t);
  const ids = Array.from({ length: 8 }, (_, i) => `T${i}`);
  const got = await Promise.all(ids.map((id) => reservePort(file, id, { isFree: allFree, base: 7000, span: 8 })));
  assert.equal(new Set(got.map((g) => g.port)).size, 8);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).reservations).length, 8);
});

test('a stale lock is taken over, a live one times out', async (t) => {
  const file = tmpFile(t);
  fs.writeFileSync(`${file}.lock`, 'other');
  await assert.rejects(reservePort(file, 'T1.a', { isFree: allFree, lockWaitMs: 100 }), /locked/);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(`${file}.lock`, old, old);
  assert.equal((await reservePort(file, 'T1.a', { isFree: allFree })).reused, false);
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test('releasePort frees the port for another task', async (t) => {
  const file = tmpFile(t);
  const a = await reservePort(file, 'T1.a', { isFree: allFree, base: 4300, span: 1 });
  assert.equal(await releasePort(file, 'T1.a'), a.port);
  assert.equal(await releasePort(file, 'T1.a'), null);
  assert.equal((await reservePort(file, 'T1.b', { isFree: allFree, base: 4300, span: 1 })).port, a.port);
  assert.equal(await releasePort(tmpFile(t), 'none'), null);
});

test('portIsFree sees a listening server', async (t) => {
  const srv = net.createServer();
  await new Promise((r) => srv.listen({ port: 0 }, r));
  t.after(() => srv.close());
  assert.equal(await portIsFree(srv.address().port), false);
});

test('cli: port reserves, reuses, avoids and releases', (t) => {
  const root = tmpProject(t);
  const run = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(run.code, 0, run.stderr);
  const { runId } = run.json;
  const a = cli(root, ['port', runId, 'T1.ui']);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(a.json.taskId, 'T1.ui');
  assert.equal(cli(root, ['port', runId, 'T1.ui']).json.port, a.json.port);
  assert.ok(fs.existsSync(path.join(root, '.brief2app', 'runs', runId, 'artifacts', 'ports.json')));
  assert.notEqual(cli(root, ['port', runId, 'T1.other', '--avoid', String(a.json.port)]).json.port, a.json.port);
  assert.equal(cli(root, ['port', runId, 'T1.ui', '--release']).json.released, a.json.port);
  assert.notEqual(cli(root, ['port', runId]).code, 0);
  assert.notEqual(cli(root, ['port', runId, 'T1.x', '--avoid', 'abc']).code, 0);
});

test('reservePort reads a hand-kept flat ports.json, skips its ports and keeps every entry', async (t) => {
  const file = tmpFile(t);
  fs.writeFileSync(file, JSON.stringify({ 'T2.a': 6000, 'T2.b': { port: 6001 } }));
  const r = await reservePort(file, 'T2.c', { isFree: allFree, base: 6000, span: 3 });
  assert.equal(r.port, 6002);
  const again = await reservePort(file, 'T2.a', { isFree: allFree, base: 6000, span: 3 });
  assert.deepEqual([again.port, again.reused], [6000, true]);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(saved.reservations).sort(), ['T2.a', 'T2.b', 'T2.c']);
  assert.equal(saved.reservations['T2.b'].port, 6001);
});

test('releasePort works on a flat ports.json', async (t) => {
  const file = tmpFile(t);
  fs.writeFileSync(file, JSON.stringify({ 'T2.a': 6000, 'T2.b': 6001 }));
  assert.equal(await releasePort(file, 'T2.a'), 6000);
  assert.equal(await releasePort(file, 'T2.zz'), null);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { reservations: { 'T2.b': { port: 6001 } } });
});

test('readReservations names the bad entry and accepts an empty file', async (t) => {
  const file = tmpFile(t);
  assert.deepEqual(readReservations(file), { reservations: {} });
  fs.writeFileSync(file, '{}');
  assert.deepEqual(readReservations(file), { reservations: {} });
  fs.writeFileSync(file, JSON.stringify({ 'T2.a': 'soon' }));
  assert.throws(() => readReservations(file), /"T2\.a" has no port number/);
  fs.writeFileSync(file, '[]');
  assert.throws(() => readReservations(file), /must be a JSON object/);
});
