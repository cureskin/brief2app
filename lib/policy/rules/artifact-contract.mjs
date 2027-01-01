import fs from 'node:fs';
import path from 'node:path';
import { validate } from '../../util/validate.mjs';
import { isInside, readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import { isForegroundRole } from '../../core/delivery/agent-health.mjs';
import { discover } from '../../core/profiles/catalog.mjs';
import { fixRoundThreadErrors } from '../../core/delivery/pr-threads.mjs';

export const MAX_SHELL_BLOCKS = 2;

/**
 * Background shells a developer or integrator started and that have no completion notice or stop in its transcript.
 * Returns [] when the transcript is unavailable, the role is another, or the agent was already held MAX_SHELL_BLOCKS times.
 */
export function openShellsAtStop(event, run, readTranscript) {
  if (!isForegroundRole(event.agentType) || !event.transcriptPath || !readTranscript) return [];
  let shells;
  try { shells = readTranscript(event.transcriptPath).openShells; } catch { return []; }
  if (!shells.length) return [];
  const file = path.join(run.dir, 'logs', 'shell-stop-blocks.json');
  const counts = readJsonIfExists(file) || {};
  const id = event.agentId || event.transcriptPath;
  if ((counts[id] || 0) >= MAX_SHELL_BLOCKS) return [];
  counts[id] = (counts[id] || 0) + 1;
  try { writeJson(file, counts); } catch { /* counting is best effort */ }
  return shells;
}

/** Last JSON object in a message: a ```json fenced block or a bare trailing object. */
export function extractResult(message) {
  if (!message) return null;
  const fences = [...message.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map((m) => m[1]);
  const candidates = fences.reverse();
  const lastBrace = message.lastIndexOf('\n{');
  if (lastBrace !== -1) candidates.push(message.slice(lastBrace + 1));
  if (message.trim().startsWith('{')) candidates.push(message.trim());
  for (const c of candidates) {
    try {
      const v = JSON.parse(c.trim());
      if (v && typeof v === 'object' && 'status' in v) return v;
    } catch {
      /* try next */
    }
  }
  return null;
}

export function checkResult(result, profile, { runDir, projectRoot }) {
  const errors = [];
  if (!result) return ['Final message must end with a ```json block matching agent-result.schema.json ({status, outputs, summary, questions?, usage?}).'];
  const v = validate('agent-result.schema.json', result);
  if (!v.valid) return v.errors.map((e) => `agent result ${e}`);
  if (result.status !== 'done') return errors;
  const resolved = result.outputs.map((p) => (path.isAbsolute(p) ? p : path.resolve(runDir, p)));
  for (const abs of resolved) {
    if (!isInside(projectRoot, abs) && !isInside(runDir, abs)) errors.push(`output ${abs} is outside the project`);
    else if (!fs.existsSync(abs)) errors.push(`output ${abs} does not exist`);
  }
  for (const out of profile.x.outputs) {
    const matches = resolved.filter((abs) => path.basename(abs).startsWith(out.artifact) && fs.existsSync(abs));
    if (!matches.length) {
      if (out.optional) continue;
      errors.push(`declared output "${out.artifact}" missing from outputs[]`);
      continue;
    }
    if (!out.schema) continue;
    for (const abs of matches) {
      if (!abs.endsWith('.json')) {
        errors.push(`${path.basename(abs)} matches "${out.artifact}", which must be a JSON file validated by ${out.schema}`);
        continue;
      }
      let data;
      try {
        data = JSON.parse(fs.readFileSync(abs, 'utf8'));
      } catch (err) {
        errors.push(`${path.basename(abs)} is not valid JSON: ${err.message}`);
        continue;
      }
      const r = validate(out.schema, data);
      if (!r.valid) errors.push(...r.errors.map((e) => `${path.basename(abs)} (${out.schema}) ${e}`));
    }
  }
  return errors;
}

/** The base developer or a per-repo `<repo>-developer`. */
export const isDeveloperRole = (name) => name === 'developer' || name.endsWith('-developer');

/** A subagent must end with a result that matches agent-result.schema.json, and every output its role declares must exist and validate. */
export const artifactContract = {
  id: 'artifact-contract',
  events: ['agent.stop'],
  check(event, facts) {
    const run = facts.run;
    if (!run?.dir) return null;
    const name = String(event.agentType || '').split(':').pop();
    const { profiles } = discover({ projectRoot: event.projectRoot });
    const profile = profiles[name];
    if (!profile) return null; // not a brief2app role
    const result = extractResult(event.lastMessage);
    const errors = checkResult(result, profile, { runDir: run.dir, projectRoot: event.projectRoot });
    if (result?.status === 'done' && isDeveloperRole(name)) errors.push(...fixRoundThreadErrors(run.dir, name, event.lastMessage));
    const shells = openShellsAtStop(event, run, facts.readTranscript);
    if (shells.length) {
      errors.push(`background shells still running: ${shells.map((sh) => `${sh.id} (${sh.command || 'command unknown'})`).join('; ')}. `
        + 'Wait for each completion notification and read its output once, or stop it with TaskStop; never return while a shell runs.');
    }
    if (!errors.length) return null;
    return `brief2app artifact check failed for ${name}:\n- ${errors.slice(0, 20).join('\n- ')}\nFix the outputs, then end with the JSON result block again.`;
  },
};
