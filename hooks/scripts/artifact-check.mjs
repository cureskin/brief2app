#!/usr/bin/env node
// SubagentStop: a brief2app subagent must end with a JSON result matching
// agent-result.schema.json, and every declared output artifact must exist and validate.
// Blocks (decision: block) with the errors so the subagent fixes its output.
import fs from 'node:fs';
import path from 'node:path';
import { runHook, isMain, projectRootOf, activeRun, hookLog } from './_hook.mjs';
import { validate } from '../../lib/validate.mjs';
import { discover } from '../../lib/profiles.mjs';
import { isInside } from '../../lib/fsutil.mjs';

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

export function decide(input, { env = process.env } = {}) {
  const projectRoot = projectRootOf(input, env);
  const run = activeRun(projectRoot);
  if (!run?.dir) return { exitCode: 0, stdout: '' };
  const name = String(input.agent_type || '').split(':').pop();
  const { profiles } = discover({ projectRoot });
  const profile = profiles[name];
  if (!profile) return { exitCode: 0, stdout: '' }; // not a brief2app role
  const errors = checkResult(extractResult(input.last_assistant_message), profile, { runDir: run.dir, projectRoot });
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
