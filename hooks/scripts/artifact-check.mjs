#!/usr/bin/env node
// SubagentStop: a brief2app subagent must end with a JSON result matching
// agent-result.schema.json, and every declared output artifact must exist and validate.
// Blocks (decision: block) with the errors so the subagent fixes its output.
// Developers and integrators are also held back while background shells they started are still open
// (read from the agent transcript), at most MAX_SHELL_BLOCKS times per agent so a missed notice never traps one.
// A developer that returns done from a fix round needs a reply in each review thread of its PR, as recorded by
// `brief2app pr-threads` (run files only: this hook makes no network call).
import fs from 'node:fs';
import path from 'node:path';
import { runHook, isMain, projectRootOf, activeRun, hookLog } from './_hook.mjs';
import { validate } from '../../lib/util/validate.mjs';
import { discover } from '../../lib/core/profiles/catalog.mjs';
import { isInside, readJsonIfExists, writeJson } from '../../lib/util/fsutil.mjs';
import { isForegroundRole } from '../../lib/core/delivery/agent-health.mjs';
import { readTranscript } from '../../lib/hosts/claude-code/transcripts.mjs';
import { fixRoundThreadErrors } from '../../lib/core/delivery/pr-threads.mjs';

export const MAX_SHELL_BLOCKS = 2;

/**
 * Background shells a developer or integrator started and that have no completion notice or stop in its transcript.
 * Returns [] when the transcript is unavailable, the role is another, or the agent was already held MAX_SHELL_BLOCKS times.
 */
export function openShellsAtStop(input, run) {
  if (!isForegroundRole(input.agent_type) || !input.agent_transcript_path) return [];
  let shells;
  try { shells = readTranscript(input.agent_transcript_path).openShells; } catch { return []; }
  if (!shells.length) return [];
  const file = path.join(run.dir, 'logs', 'shell-stop-blocks.json');
  const counts = readJsonIfExists(file) || {};
  const id = input.agent_id || input.agent_transcript_path;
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
const isDeveloperRole = (name) => name === 'developer' || name.endsWith('-developer');

export function decide(input, { env = process.env } = {}) {
  const projectRoot = projectRootOf(input, env);
  const run = activeRun(projectRoot);
  if (!run?.dir) return { exitCode: 0, stdout: '' };
  const name = String(input.agent_type || '').split(':').pop();
  const { profiles } = discover({ projectRoot });
  const profile = profiles[name];
  if (!profile) return { exitCode: 0, stdout: '' }; // not a brief2app role
  const result = extractResult(input.last_assistant_message);
  const errors = checkResult(result, profile, { runDir: run.dir, projectRoot });
  if (result?.status === 'done' && isDeveloperRole(name)) errors.push(...fixRoundThreadErrors(run.dir, name, input.last_assistant_message));
  const shells = openShellsAtStop(input, run);
  if (shells.length) {
    errors.push(`background shells still running: ${shells.map((sh) => `${sh.id} (${sh.command || 'command unknown'})`).join('; ')}. `
      + 'Wait for each completion notification and read its output once, or stop it with TaskStop; never return while a shell runs.');
  }
  if (!errors.length) return { exitCode: 0, stdout: '' };
  hookLog(run, { role: 'artifact-check', agent: name, decision: 'block', errors });
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      decision: 'block',
      reason: `brief2app artifact check failed for ${name}:\n- ${errors.slice(0, 20).join('\n- ')}\nFix the outputs, then end with the JSON result block again.`,
    }),
  };
}

if (isMain(import.meta.url)) runHook((input) => decide(input), { failClosed: true });
