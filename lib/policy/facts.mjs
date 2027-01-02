import fs from 'node:fs';
import path from 'node:path';
import { activeRun, readJsonSafe } from '../core/run/active-run.mjs';
import { isApproved } from '../core/run/approvals.mjs';
import { createForkCache } from './fork-cache.mjs';
import { resolveTarget } from '../core/improve/improve-target.mjs';

/**
 * Facts the rules read, each computed on first use and kept for the event: the active run and its files, G2, the
 * improvement repos. `ports` are what the host passes in: `exec` (run git or gh), `env`, `pluginRoot`, `cacheDir` (where lookups of GitHub facts are remembered).
 * A rule never reads the run folder itself, so a host with another event shape shares the same reads.
 *
 * @param {import('./event.mjs').PolicyEvent} event
 * @param {{ exec?: Function, env?: object, pluginRoot?: string }} [ports]
 */
export function createFacts(event, { exec, env = {}, pluginRoot, cacheDir } = {}) {
  const memo = new Map();
  const once = (key, make) => (memo.has(key) ? memo.get(key) : memo.set(key, make()).get(key));
  const runFile = (...parts) => readJsonSafe(path.join(facts.run.dir, ...parts));
  const facts = {
    exec,
    env,
    pluginRoot,
    projectRoot: event.projectRoot,
    get run() { return once('run', () => activeRun(event.projectRoot)); },
    get stopFile() { return once('stop', () => fs.existsSync(path.join(event.projectRoot, '.brief2app', 'STOP'))); },
    get state() { return once('state', () => runFile('run-state.json')); },
    get effective() { return once('effective', () => runFile('effective-config.json')); },
    get architecture() { return once('architecture', () => runFile('artifacts', 'architecture.json')); },
    get improve() { return once('improve', () => runFile('improve.json') || {}); },
    get g2Approved() { return once('g2', () => isApproved(facts.run.dir, 'G2')); },
    /** Lowercase owner/repo of the self-improvement target when selfImprove.mode is on, else ''. */
    get improveTarget() {
      return once('improveTarget', () => {
        const si = facts.effective?.config?.selfImprove;
        if (!si || (si.mode ?? 'on') !== 'on') return '';
        try { return resolveTarget({ orgTarget: si.target }).repo?.toLowerCase() || ''; } catch { return ''; }
      });
    },
    /** Forks and their parents: `improve.json`'s fork and target are known up front, other lookups are cached for an hour. */
    get forkParents() {
      return once('forkParents', () => {
        const { target, fork } = facts.improve;
        return createForkCache({ cacheDir, seed: target && fork ? { [String(fork).toLowerCase()]: String(target).toLowerCase() } : {} });
      });
    },
    get improveRepos() {
      return once('improveRepos', () => new Set([facts.improve.target, facts.improve.fork].filter(Boolean).map((r) => r.toLowerCase())));
    },
  };
  return facts;
}
