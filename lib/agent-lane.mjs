// The per-repo developer of the continuous flow (`<repo>-developer`): a "Your repo" section the orchestrator writes,
// then the plugin's developer profile under a fixed heading. The section is the generator's input and belongs to
// people (edit it freely: `agents status` ignores it); everything else is regenerated from the plugin's developer
// profile when that changes (ADR-033). Neutral: nothing here names a runtime.
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT } from './deps.mjs';

export const LANE_HEADING = '## Developer profile (brief2app)';
export const BASE_DEVELOPER = path.join(PLUGIN_ROOT, 'agents', 'delivery', 'developer.md');

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/** `{ start, heading }`: where the body begins and where the heading line begins in a profile text, or null without the heading. */
function locate(text) {
  const m = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
  const heading = text.search(new RegExp(`^${LANE_HEADING.replace(/[()]/g, '\\$&')}\\r?$`, 'm'));
  return m && heading >= m[0].length ? { start: m[0].length, heading } : null;
}

/** The "Your repo" section of a developer profile text (what comes before the heading), or null when it has no heading. */
export function preambleOf(text) {
  const at = locate(text);
  return at ? text.slice(at.start, at.heading).trimEnd() : null;
}

/** `text` without its "Your repo" section: the part of a lane developer that is generated. */
export function canon(text) {
  const at = locate(text);
  return at ? text.slice(0, at.start) + text.slice(at.heading) : text;
}

/**
 * The `<role>` profile text in the plugin's (Claude Code) format: the base developer's frontmatter with its name,
 * description and `x-brief2app.role` replaced, the preamble, the heading and the base developer's body.
 */
export function render({ role, description, preamble, baseText = fs.readFileSync(BASE_DEVELOPER, 'utf8') }) {
  const m = baseText.match(FRONTMATTER);
  if (!m) throw new Error(`${BASE_DEVELOPER}: missing frontmatter`);
  const fm = m[1]
    .replace(/^name: .*$/m, `name: ${role}`)
    .replace(/^description: .*$/m, `description: ${JSON.stringify(String(description).slice(0, 300))}`)
    .replace(/^ {2}role: .*$/m, `  role: ${role}`);
  return `---\n${fm}\n---\n${String(preamble).trim()}\n\n${LANE_HEADING}\n${m[2]}`;
}

/** What a lane developer is generated from besides the plugin: its run (the org config it was started with) and the model settings the runtime's export reads. */
export const inputs = ({ run, role, config }) => ({ run: run ?? null, models: config?.agents?.models?.[role] ?? null, tiers: config?.agents?.tiers ?? null });
