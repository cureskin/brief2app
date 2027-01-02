import os from 'node:os';
import fs from 'node:fs';

export const DEFAULTS = Object.freeze({
  mode: 'adaptive',
  scaleUpBelowCpuPct: 75,
  scaleDownAboveCpuPct: 90,
  sustainedHighMinutes: 5,
  minDevelopers: 1,
  maxDevelopers: 16,
  minFreeMemoryMb: 1536,
  memoryPerDeveloperMb: 700,
});

/** Effective parallelism settings from the org config budgets block. */
export function settings(budgets = {}) {
  const p = { ...DEFAULTS, ...(budgets.parallelism || {}) };
  if (p.mode === 'fixed') p.maxDevelopers = budgets.maxParallelDevelopers ?? 4;
  return p;
}

const cpuTimes = () => os.cpus().reduce((a, c) => {
  const t = c.times;
  a.idle += t.idle;
  a.total += t.user + t.nice + t.sys + t.idle + t.irq;
  return a;
}, { idle: 0, total: 0 });

/** Machine-wide CPU busy percent over sampleMs, and available memory in MB. */
export async function sample(sampleMs = 1000) {
  const a = cpuTimes();
  await new Promise((r) => setTimeout(r, sampleMs));
  const b = cpuTimes();
  const total = b.total - a.total;
  const cpuPct = total > 0 ? Math.round((1 - (b.idle - a.idle) / total) * 1000) / 10 : 0;
  return { cpuPct, availableMemoryMb: availableMemoryMb(), cpus: os.cpus().length };
}

function availableMemoryMb() {
  try {
    const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    if (m) return Math.round(Number(m[1]) / 1024);
  } catch { /* not Linux */ }
  return Math.round(os.freemem() / 1048576);
}

/**
 * Decide how many developers may start now.
 * action: start (canStart > 0), hold, noRefill (CPU above the scale-down mark: do not start
 * a developer when one finishes) or stopNewest (CPU above the mark for sustainedHighMinutes:
 * stop the most recently started developer). Never goes below minDevelopers.
 */
export function decide({ cpuPct, availableMemoryMb, running, highSince = null, now = Date.now(), cfg = DEFAULTS }) {
  const room = Math.max(0, cfg.maxDevelopers - running);
  if (cfg.mode === 'fixed') {
    return { action: room > 0 ? 'start' : 'hold', canStart: room, highSince: null, reason: `fixed cap ${cfg.maxDevelopers}` };
  }
  const belowMinimum = Math.max(0, cfg.minDevelopers - running);
  if (belowMinimum > 0 && (cpuPct >= cfg.scaleUpBelowCpuPct || availableMemoryMb - cfg.minFreeMemoryMb < cfg.memoryPerDeveloperMb)) {
    return { action: 'start', canStart: Math.min(room, belowMinimum), highSince: null, reason: `below the minimum of ${cfg.minDevelopers}` };
  }
  if (cpuPct > cfg.scaleDownAboveCpuPct) {
    const since = highSince ?? now;
    const sustained = now - since >= cfg.sustainedHighMinutes * 60000;
    const action = sustained && running > cfg.minDevelopers ? 'stopNewest' : 'noRefill';
    return { action, canStart: 0, highSince: since, reason: `CPU ${cpuPct}% above ${cfg.scaleDownAboveCpuPct}%` };
  }
  if (cpuPct >= cfg.scaleUpBelowCpuPct) {
    return { action: 'hold', canStart: 0, highSince: null, reason: `CPU ${cpuPct}% between ${cfg.scaleUpBelowCpuPct}% and ${cfg.scaleDownAboveCpuPct}%` };
  }
  const byMemory = Math.floor((availableMemoryMb - cfg.minFreeMemoryMb) / cfg.memoryPerDeveloperMb);
  if (byMemory < 1) {
    return { action: 'hold', canStart: 0, highSince: null, reason: `${availableMemoryMb} MB free, keeping ${cfg.minFreeMemoryMb} MB` };
  }
  const perDeveloper = running > 0 ? Math.max(cpuPct / running, 5) : 10;
  const byCpu = Math.max(1, Math.floor((cfg.scaleUpBelowCpuPct - cpuPct) / perDeveloper));
  const canStart = Math.min(room, byMemory, byCpu);
  return { action: canStart > 0 ? 'start' : 'hold', canStart, highSince: null, reason: canStart > 0 ? `CPU ${cpuPct}%, ${availableMemoryMb} MB free` : `at the maximum of ${cfg.maxDevelopers}` };
}

export const DISK_WARN_FREE_PCT = 15;

/**
 * Free disk of the filesystem holding `dir`. A warning below DISK_WARN_FREE_PCT: a live run reached 97% with 264
 * worktrees (~104 GB), because worktrees of merged or closed PRs were never removed.
 */
export function disk(dir, statfs = fs.statfsSync) {
  try {
    const s = statfs(dir);
    const freePct = s.blocks > 0 ? Math.round((s.bavail / s.blocks) * 1000) / 10 : 0;
    const freeGb = Math.round((s.bavail * s.bsize) / 1e8) / 10;
    const warning = freePct < DISK_WARN_FREE_PCT
      ? `disk ${freePct}% free (${freeGb} GB), below ${DISK_WARN_FREE_PCT}%: remove the worktrees of merged or closed PRs (git worktree remove, never --force) before starting more developers`
      : null;
    return { freePct, freeGb, warning };
  } catch (err) {
    return { freePct: null, freeGb: null, warning: `disk usage unknown: ${err.message}` };
  }
}
