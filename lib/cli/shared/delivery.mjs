import path from 'node:path';
import { readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import * as agentHealth from '../../core/delivery/agent-health.mjs';
import * as registry from '../../core/delivery/agents-registry.mjs';
import * as lessons from '../../core/delivery/lessons.mjs';
import { UsageError } from './errors.mjs';
import { artifactPath, effectiveOf } from './run-context.mjs';
import { projectRoot } from './io.mjs';

export const HEALTH_OPTIONS = {
  'stale-minutes': { type: 'string', default: String(agentHealth.HEALTH_DEFAULTS.staleMinutes) },
  'within-hours': { type: 'string', default: String(agentHealth.HEALTH_DEFAULTS.withinHours) },
  session: { type: 'string' },
  transcripts: { type: 'string' },
};

/** agents-health settings from parsed options; the session defaults to the run lock's owner. */
export function healthOptions(dir, values, usage) {
  const staleMinutes = Number(values['stale-minutes']);
  const withinHours = Number(values['within-hours']);
  if (!(staleMinutes > 0) || !(withinHours > 0)) throw new UsageError(usage);
  const session = values.session || readJsonIfExists(path.join(dir, 'lock'))?.session || process.env.B2A_SESSION;
  return { projectRoot: projectRoot(), session, transcriptsDir: values.transcripts, cacheFile: artifactPath(dir, 'agents-health-state.json'), registryFile: registry.registryFile(dir), staleMinutes, withinHours };
}

/** The watcher's config from the run's effective config: `cicd.prWatch`, `merge.requireApprovalOnHead` and `proof`. */
export function prWatchConfigOf(dir) {
  const config = effectiveOf(dir)?.config || {};
  return { prWatch: config.cicd?.prWatch, requireApprovalOnHead: config.merge?.requireApprovalOnHead === true, proof: config.proof };
}

/**
 * `lessons:` lines for the watcher and the digest: lessons added after the last digest of this run (the run's start before the
 * first one) up to a cutoff taken before they are read. `markSeen()` records that cutoff as the new point; the digest calls it
 * only after it has been shown, so a failed poll shows the same lessons next time and one added meanwhile is never skipped.
 */
export function lessonLines(dir, state) {
  const seen = artifactPath(dir, 'lessons-seen.json');
  const until = new Date().toISOString();
  const r = lessons.digestLines(projectRoot(), { since: readJsonIfExists(seen)?.at ?? state?.createdAt ?? null, until });
  return { lines: r.lines, markSeen: () => writeJson(seen, { at: until }) };
}

/** The run's GitHub account: `cicd.prWatch.selfLogin`, else `merge-order.json` `selfLogin`. */
export const runSelfLogin = (dir) => prWatchConfigOf(dir).prWatch?.selfLogin ?? readJsonIfExists(artifactPath(dir, 'merge-order.json'))?.selfLogin ?? null;
