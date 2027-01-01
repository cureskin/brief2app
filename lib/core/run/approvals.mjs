// Append-only approvals log with SHA-256 checks and downstream invalidation.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { appendJsonl, readJsonl, sha256File } from '../../util/fsutil.mjs';
import { validate } from '../../util/validate.mjs';
import { pluginVersion } from '../setup/deps.mjs';

export const approvalsPath = (runDir) => path.join(runDir, 'approvals.jsonl');

// Gate -> artifact (relative to run dir) and upstream gate.
export const GATES = {
  // G0 lives in the project profile folder (not a run): one gate on the whole profile of an existing project.
  G0: { artifact: 'project-profile.json', upstream: null },
  G1: { artifact: 'artifacts/requirements.json', upstream: null },
  G2: { artifact: 'artifacts/plan.json', upstream: 'G1' },
  G3: { artifact: (phase) => `artifacts/phase-${phase}/phase-report.md`, upstream: 'G2' },
  G4: { artifact: 'artifacts/release-record.json', upstream: 'G3' },
  G5: { artifact: 'artifacts/retro.json', upstream: null },
  BUDGET: { artifact: 'ledger.jsonl', upstream: null },
};

export function gateArtifact(gate, phase) {
  const a = GATES[gate]?.artifact;
  if (!a) throw new Error(`Unknown gate ${gate}`);
  return typeof a === 'function' ? a(phase) : a;
}

export function approverIdentity() {
  try {
    return execFileSync('git', ['config', 'user.email'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown';
  } catch {
    return process.env.USER || 'unknown';
  }
}

/**
 * Digests of every transitive upstream gate artifact, keyed by path (G3 in the chain: every phase
 * in `phases`), so re-approving an unchanged parent cannot revive a decision made on older requirements.
 */
function upstreamDigests(runDir, gate, phases) {
  const arts = [];
  for (let up = GATES[gate]?.upstream; up; up = GATES[up].upstream) {
    arts.push(...(up === 'G3' ? phases.map((p) => gateArtifact('G3', p)) : [gateArtifact(up)]));
  }
  if (!arts.length) return null;
  return Object.fromEntries(arts.map((a) => {
    const abs = path.join(runDir, a);
    return [a, fs.existsSync(abs) ? sha256File(abs) : 'missing'];
  }));
}

/**
 * Append a gate decision. The file is append-only: we never rewrite it.
 * `expectedSha256` is the digest the gate presented; approving a different revision is refused.
 */
export function recordDecision(runDir, { gate, phase, phases = [], decision, comments, data, expectedSha256, approver = approverIdentity() }) {
  const artifact = gateArtifact(gate, phase);
  const abs = path.join(runDir, artifact);
  if (!fs.existsSync(abs)) throw new Error(`Cannot record ${gate}: artifact ${artifact} does not exist`);
  const sha256 = sha256File(abs);
  if (expectedSha256 && expectedSha256 !== sha256 && decision !== 'reject') {
    throw new Error(`${artifact} changed since the ${gate} gate was presented; run the gate again to review the new revision`);
  }
  const upstream = upstreamDigests(runDir, gate, phases);
  const rec = {
    gate,
    artifact,
    sha256,
    decision,
    ...(comments ? { comments } : {}),
    approver,
    timestamp: new Date().toISOString(),
    pluginVersion: pluginVersion(),
    ...(phase ? { phase } : {}),
    ...(data ? { data } : {}),
    ...(upstream ? { upstream } : {}),
  };
  const { valid, errors } = validate('approval.schema.json', rec);
  if (!valid) throw new Error(`Invalid approval record: ${errors.join('; ')}`);
  appendJsonl(approvalsPath(runDir), rec);
  return rec;
}

export function listDecisions(runDir) {
  return readJsonl(approvalsPath(runDir));
}

function latest(decisions, gate, phase) {
  for (let i = decisions.length - 1; i >= 0; i--) {
    const d = decisions[i];
    if (d.gate === gate && (phase === undefined || d.phase === phase)) return d;
  }
  return null;
}

/**
 * Is the gate currently approved? Requires: latest decision is an approval, artifact hash
 * still matches, and the upstream gate is still valid (editing upstream invalidates downstream).
 * For G4 the upstream is every G3 phase listed in `phases`.
 */
export function isApproved(runDir, gate, { phase, phases = [], decisions = listDecisions(runDir) } = {}) {
  return explain(runDir, gate, { phase, phases, decisions }).approved;
}

export function explain(runDir, gate, { phase, phases = [], decisions = listDecisions(runDir) } = {}) {
  const d = latest(decisions, gate, phase);
  if (!d) return { approved: false, reason: `${gate}${phase ? `:${phase}` : ''} has no decision` };
  if (d.decision === 'reject') return { approved: false, reason: `${gate} was rejected: ${d.comments || 'no comment'}` };
  const abs = path.join(runDir, d.artifact);
  if (!fs.existsSync(abs) || sha256File(abs) !== d.sha256) {
    return { approved: false, reason: `${d.artifact} changed since ${gate} approval` };
  }
  // Bound to the upstream revision it was reviewed against (records predating this have none).
  for (const [a, sha] of Object.entries(d.upstream || {})) {
    const cur = path.join(runDir, a);
    if ((fs.existsSync(cur) ? sha256File(cur) : 'missing') !== sha) return { approved: false, reason: `upstream ${a} changed since ${gate} approval` };
  }
  const up = GATES[gate].upstream;
  if (up === 'G3') {
    for (const p of phases) {
      const r = explain(runDir, 'G3', { phase: p, phases, decisions });
      if (!r.approved) return { approved: false, reason: `upstream ${r.reason}` };
    }
  } else if (up) {
    const r = explain(runDir, up, { phases, decisions });
    if (!r.approved) return { approved: false, reason: `upstream ${r.reason}` };
  }
  return { approved: true, record: d };
}
