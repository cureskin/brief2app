import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { decide, settings, sample, disk, DEFAULTS, DISK_WARN_FREE_PCT } from '../lib/core/plan/parallelism.mjs';
import { tmpProject, cli, FIX } from './helpers.mjs';

const cfg = { ...DEFAULTS };

test('adaptive: starts more while CPU is low and memory allows', () => {
  const d = decide({ cpuPct: 15, availableMemoryMb: 4000, running: 4, cfg });
  assert.equal(d.action, 'start');
  assert.equal(d.canStart, 3, 'memory allows 3 (4000 - 1536) / 700');
  assert.equal(decide({ cpuPct: 15, availableMemoryMb: 20000, running: 4, cfg }).canStart, 12, 'capped at maxDevelopers 16 - 4 running');
  assert.equal(decide({ cpuPct: 60, availableMemoryMb: 20000, running: 4, cfg }).canStart, 1, 'CPU allows (75 - 60) / 15 per developer');
});

test('adaptive: holds between the marks and when memory is short', () => {
  assert.equal(decide({ cpuPct: 85, availableMemoryMb: 8000, running: 3, cfg }).action, 'hold');
  assert.equal(decide({ cpuPct: 90, availableMemoryMb: 8000, running: 3, cfg }).action, 'hold', '90% is the scale-down mark itself');
  assert.equal(decide({ cpuPct: 20, availableMemoryMb: 1800, running: 3, cfg }).action, 'hold');
  assert.equal(decide({ cpuPct: 20, availableMemoryMb: 8000, running: 16, cfg }).action, 'hold');
});

test('adaptive: above 90% stops refilling, then stops the newest, never below the minimum', () => {
  const now = Date.parse('2026-12-04T16:00:00Z');
  const first = decide({ cpuPct: 97, availableMemoryMb: 4000, running: 5, now, cfg });
  assert.equal(first.action, 'noRefill');
  assert.equal(first.highSince, now);
  const later = decide({ cpuPct: 97, availableMemoryMb: 4000, running: 5, highSince: first.highSince, now: now + 5 * 60000, cfg });
  assert.equal(later.action, 'stopNewest');
  assert.equal(decide({ cpuPct: 99, availableMemoryMb: 4000, running: 1, highSince: now, now: now + 60 * 60000, cfg }).action, 'noRefill');
  assert.equal(decide({ cpuPct: 50, availableMemoryMb: 4000, running: 2, highSince: now, now, cfg }).highSince, null, 'high period resets');
});

test('adaptive: always starts up to the minimum', () => {
  const d = decide({ cpuPct: 99, availableMemoryMb: 100, running: 0, cfg });
  assert.deepEqual([d.action, d.canStart], ['start', 1]);
});

test('fixed mode uses maxParallelDevelopers', () => {
  const f = settings({ maxParallelDevelopers: 3, parallelism: { mode: 'fixed' } });
  assert.equal(f.maxDevelopers, 3);
  assert.deepEqual([decide({ cpuPct: 99, availableMemoryMb: 0, running: 1, cfg: f }).canStart], [2]);
  assert.equal(settings({}).mode, 'adaptive');
});

test('sample reports CPU percent and available memory', async () => {
  const s = await sample(50);
  assert.ok(s.cpuPct >= 0 && s.cpuPct <= 100);
  assert.ok(s.availableMemoryMb > 0);
});

test('adaptive: with no developer running and room, starts by load, not only up to the minimum', () => {
  const d = decide({ cpuPct: 7, availableMemoryMb: 14000, running: 0, cfg });
  assert.equal(d.action, 'start');
  assert.ok(d.canStart > 1, `expected more than 1, got ${d.canStart}`);
});

test('adaptive: scale marks are 75% up and 90% down', () => {
  assert.equal(DEFAULTS.scaleUpBelowCpuPct, 75);
  assert.equal(DEFAULTS.scaleDownAboveCpuPct, 90);
  assert.equal(decide({ cpuPct: 91, availableMemoryMb: 8000, running: 3, cfg }).action, 'noRefill');
});

test('disk warns below 15% free so worktrees of merged PRs get removed', () => {
  assert.equal(DISK_WARN_FREE_PCT, 15);
  const fs = (bavail) => () => ({ blocks: 1000, bavail, bsize: 1e8 });
  assert.deepEqual(disk('/x', fs(500)), { freePct: 50, freeGb: 50, warning: null });
  const low = disk('/x', fs(30));
  assert.equal(low.freePct, 3);
  assert.match(low.warning, /^disk 3% free \(3 GB\), below 15%: remove the worktrees of merged or closed PRs \(git worktree remove, never --force\)/);
  assert.equal(disk('/x', fs(150)).warning, null, 'exactly 15% is fine');
  assert.match(disk('/x', () => { throw new Error('ENOENT'); }).warning, /disk usage unknown: ENOENT/);
  assert.equal(disk('/x', () => ({ blocks: 0, bavail: 0, bsize: 4096 })).freePct, 0);
});

test('parallelism CLI reports disk and its warnings', (t) => {
  const dir = tmpProject(t);
  const run = cli(dir, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(run.code, 0, run.stderr);
  const r = cli(dir, ['parallelism', run.json.runId, '--running', '1', '--sample-ms', '20']);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.json.disk.freePct >= 0 && r.json.disk.freePct <= 100);
  assert.deepEqual(r.json.warnings, r.json.disk.warning ? [r.json.disk.warning] : []);
});
