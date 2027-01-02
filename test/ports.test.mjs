import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { reservePort, reservePorts, releasePort, releaseTask, withFileLock, readReservations, preferredPort, portIsFree, PORT_DEFAULTS } from '../lib/core/delivery/ports.mjs';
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

test('reservePorts gives each label its own port, stable on re-run, never another task\'s', async (t) => {
  const file = tmpFile(t);
  const opts = { isFree: allFree, base: 6100, span: 6, now: () => Date.parse('2026-12-27T10:00:00Z') };
  const a = await reservePorts(file, 'T1.a', ['api', 'e2e'], opts);
  assert.deepEqual(Object.keys(a.ports), ['api', 'e2e']);
  assert.notEqual(a.ports.api, a.ports.e2e);
  assert.deepEqual(a.reused, []);
  const again = await reservePorts(file, 'T1.a', ['e2e', 'api', 'ui', 'ui'], opts);
  assert.deepEqual([again.ports.api, again.ports.e2e], [a.ports.api, a.ports.e2e]);
  assert.deepEqual(again.reused, ['e2e', 'api']);
  assert.ok(![a.ports.api, a.ports.e2e].includes(again.ports.ui));
  const b = await reservePorts(file, 'T1.b', ['api'], opts);
  assert.ok(!Object.values(again.ports).includes(b.ports.api), 'a different task never gets them');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8')).reservations;
  assert.deepEqual(Object.keys(saved).sort(), ['T1.a#api', 'T1.a#e2e', 'T1.a#ui', 'T1.b#api']);
  assert.equal(saved['T1.a#api'].reservedAt, '2026-12-27T10:00:00.000Z');
  const before = fs.statSync(file).mtimeMs;
  await reservePorts(file, 'T1.a', ['api'], opts);
  assert.equal(fs.statSync(file).mtimeMs, before, 'a full re-run does not rewrite the file');
});

test('reservePorts skips avoided, busy and unlabelled ports, and checks its input', async (t) => {
  const file = tmpFile(t);
  const plain = await reservePort(file, 'T1.a', { isFree: allFree, base: 6200, span: 5 });
  const r = await reservePorts(file, 'T1.b', ['api', 'e2e'], { base: 6200, span: 5, avoid: [6201], isFree: async (p) => p !== 6202 });
  for (const p of Object.values(r.ports)) assert.ok(![plain.port, 6201, 6202].includes(p), String(p));
  await assert.rejects(reservePorts(file, 'T1.c', ['x', 'y', 'z'], { isFree: allFree, base: 6200, span: 5 }), /No free port/);
  await assert.rejects(reservePorts(file, 'T1.c', [], { isFree: allFree }), /at least one port label/);
  await assert.rejects(reservePorts(file, 'T1.c', ['bad label'], { isFree: allFree }), /port label "bad label"/);
  await assert.rejects(reservePorts(file, 'T1#c', ['api'], { isFree: allFree }), /must not contain "#"/);
  await assert.rejects(reservePort(file, 'T1#c', { isFree: allFree }), /must not contain "#"/);
  await assert.rejects(reservePort(file, '', { isFree: allFree }), /taskId is required/);
});

test('parallel labelled reservations get distinct ports (file lock)', async (t) => {
  const file = tmpFile(t);
  const got = await Promise.all(Array.from({ length: 4 }, (_, i) => reservePorts(file, `T${i}`, ['api', 'e2e'], { isFree: allFree, base: 7100, span: 8 })));
  assert.equal(new Set(got.flatMap((g) => Object.values(g.ports))).size, 8);
});

test('releaseTask frees the unlabelled port and every label of the task only', async (t) => {
  const file = tmpFile(t);
  const opts = { isFree: allFree, base: 6300, span: 6 };
  const plain = await reservePort(file, 'T1.a', opts);
  const labelled = await reservePorts(file, 'T1.a', ['api', 'e2e'], opts);
  const other = await reservePorts(file, 'T1.ab', ['api'], opts);
  assert.deepEqual(await releaseTask(file, 'T1.a'), { port: plain.port, ports: labelled.ports });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).reservations), ['T1.ab#api']);
  assert.deepEqual(await releaseTask(file, 'T1.a'), { port: null, ports: {} });
  await reservePorts(file, 'T2', ['api'], opts);
  assert.equal(await releasePort(file, 'T2'), null, 'releasePort returns the unlabelled port and frees the labels');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).reservations), ['T1.ab#api']);
  assert.equal(other.ports.api > 0, true);
});

test('withFileLock releases its lock when fn throws', async (t) => {
  const file = tmpFile(t);
  await assert.rejects(withFileLock(file, async () => { throw new Error('boom'); }, { lockWaitMs: 100, lockStaleMs: 1000 }), /boom/);
  assert.equal(fs.existsSync(`${file}.lock`), false);
});

test('cli: port --name reserves labelled ports, stable on re-run, and --release frees them all', (t) => {
  const root = tmpProject(t);
  const run = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(run.code, 0, run.stderr);
  const { runId } = run.json;
  const a = cli(root, ['port', runId, 'T1.ui', '--name', 'api', '--name', 'e2e']);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(a.json.taskId, 'T1.ui');
  assert.notEqual(a.json.ports.api, a.json.ports.e2e);
  assert.deepEqual(cli(root, ['port', runId, 'T1.ui', '--name', 'api', '--name', 'e2e']).json.ports, a.json.ports);
  const other = cli(root, ['port', runId, 'T1.api', '--name', 'api']).json.ports.api;
  assert.ok(!Object.values(a.json.ports).includes(other));
  assert.deepEqual(cli(root, ['port', runId, 'T1.ui', '--release']).json, { taskId: 'T1.ui', released: null, releasedPorts: a.json.ports });
  assert.deepEqual(cli(root, ['port', runId, 'T1.ui', '--release']).json, { taskId: 'T1.ui', released: null });
  assert.equal(cli(root, ['port', runId, '--name', 'api']).code, 64);
  assert.equal(cli(root, ['port', runId, 'T1.x', '--name', 'a b']).code, 1);
});
