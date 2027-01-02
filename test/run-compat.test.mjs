// A run folder written by v0.42.0 (fixtures/run-v0.42, redacted, with its hash-chained approvals, ledger, plan and PR
// tracker) must open in every later version: the read commands answer exactly as recorded in fixtures/run-v0.42/snapshots.json,
// and a write on top of it (a ledger entry) still reads back. Regenerate the snapshots with UPDATE_GOLDEN=1 (only
// when a change to an answer is intended and reviewed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FIX, tmpProject, write, cli } from './helpers.mjs';

const RUN_ID = '20270101-200211-fbd8ea';
const SRC = path.join(FIX, 'run-v0.42');
const SNAPSHOTS = path.join(SRC, 'snapshots.json');
const update = process.env.UPDATE_GOLDEN === '1';

function open(t) {
  const root = tmpProject(t);
  fs.cpSync(path.join(SRC, RUN_ID), path.join(root, '.brief2app', 'runs', RUN_ID), { recursive: true });
  write(path.join(root, '.brief2app', 'active-run'), `${RUN_ID}\n`);
  const bin = path.join(root, 'fake-bin');
  write(path.join(bin, 'gh'), `#!/bin/sh\ncat "${path.join(FIX, 'graphql', 'open-green.json')}"\n`);
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  return { root, env: { B2A_RUNTIME: 'claude-code', PATH: `${bin}:${process.env.PATH}`, USER: 'ubuntu' } };
}

const TIME_KEYS = /^(generatedAt|checkedAt|updatedAt|startedAt|ts|timestamp|now)$/;
const mask = (root) => (value) => JSON.parse(JSON.stringify(value, (k, v) => (TIME_KEYS.test(k) && typeof v === 'string' ? '<time>' : typeof v === 'string' ? v.split(root).join('<root>') : v)));

const READS = [
  ['status', 'status', RUN_ID], ['next', 'next', RUN_ID], ['gate G1', 'gate', RUN_ID, 'G1'], ['gate G2', 'gate', RUN_ID, 'G2'],
  ['budget status', 'budget', 'status', RUN_ID], ['plan check', 'plan', 'check', RUN_ID], ['plan batches P1', 'plan', 'batches', RUN_ID, 'P1'],
  ['gaps list', 'gaps', 'list', RUN_ID], ['models', 'models', RUN_ID], ['pr-digest --json', 'pr-digest', RUN_ID, '--json'],
];

test('the v0.42.0 run folder answers the read commands as recorded', (t) => {
  const { root, env } = open(t);
  const got = {};
  for (const [name, ...args] of READS) {
    const r = cli(root, args, env);
    got[name] = { code: r.code, out: r.json ? mask(root)(r.json) : r.stdout.split(root).join('<root>'), err: r.stderr.split(root).join('<root>').split('\n')[0] };
  }
  if (update) fs.writeFileSync(SNAPSHOTS, `${JSON.stringify(got, null, 2)}\n`);
  assert.deepEqual(got, JSON.parse(fs.readFileSync(SNAPSHOTS, 'utf8')));
  assert.equal(got.status.code, 0);
  assert.equal(got['gate G2'].out.ready, true);
});

test('the approvals chain and the recorded gates still verify', (t) => {
  const { root, env } = open(t);
  const s = cli(root, ['status', RUN_ID], env);
  assert.equal(s.code, 0, s.stderr);
  const lines = fs.readFileSync(path.join(root, '.brief2app', 'runs', RUN_ID, 'approvals.jsonl'), 'utf8').trim().split('\n');
  assert.deepEqual(lines.map((l) => JSON.parse(l).gate), ['G1', 'G2']);
});

test('a write on the old run folder appends to the ledger and reads back', (t) => {
  const { root, env } = open(t);
  const before = cli(root, ['budget', 'status', RUN_ID], env).json.totals.usd;
  const rec = cli(root, ['budget', 'record', RUN_ID, '--role', 'developer', '--model', 'sonnet', '--in', '100', '--out', '10', '--usd', '0.05', '--phase', 'P1'], env);
  assert.equal(rec.code, 0, rec.stderr);
  const after = cli(root, ['budget', 'status', RUN_ID], env).json.totals.usd;
  assert.equal(Math.round((after - before) * 100), 5);
});
