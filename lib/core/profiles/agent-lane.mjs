// The per-repo developer of the continuous flow (`<repo>-developer`): a "Your repo" section the orchestrator writes,
// then the plugin's developer profile under a fixed heading. The section is the generator's input and belongs to
// people (edit it freely: `agents status` ignores it); everything else is regenerated from the plugin's developer
// profile when that changes (ADR-034). Neutral: nothing here names a runtime.
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT } from '../setup/deps.mjs';

export const LANE_HEADING = '## Developer profile (brief2app)';
export const BASE_DEVELOPER = path.join(PLUGIN_ROOT, 'agents', 'delivery', 'developer.md');
export const BASE_MIGRATION_DEVELOPER = path.join(PLUGIN_ROOT, 'agents', 'delivery', 'migration-developer.md');

/** The two lane profiles: `<repo>-developer` from the developer profile, `<repo>-migration-developer` from the migration developer's. `kind` is the provenance kind. */
export const LANES = Object.freeze({
  developer: { kind: 'lane-developer', file: BASE_DEVELOPER },
  migration: { kind: 'lane-migration-developer', file: BASE_MIGRATION_DEVELOPER },
});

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

/** The part of a profile text after its frontmatter, trimmed: all of it counts as the repo section when the developer profile's heading is missing. */
export function bodyOf(text) {
  const m = text.match(FRONTMATTER);
  return m ? m[2].trim() : text.trim();
}

/**
 * Why the plugin's part of a lane developer cannot be told from the rest without a person, or null: the heading is missing or
 * appears twice, or a section after it is not one of the plugin's developer profile (one somebody added by hand).
 */
export function problemOf(text, baseText = fs.readFileSync(BASE_DEVELOPER, 'utf8')) {
  const lines = text.replace(FRONTMATTER, '$2').split(/\r?\n/);
  const at = lines.flatMap((l, i) => (l.trimEnd() === LANE_HEADING ? [i] : []));
  if (!at.length) return `the "${LANE_HEADING}" heading is missing`;
  if (at.length > 1) return `the "${LANE_HEADING}" heading appears ${at.length} times`;
  const known = new Set((baseText.match(/^## .+$/gm) ?? []).map((l) => l.trimEnd()));
  const extra = lines.slice(at[0] + 1).find((l) => /^## /.test(l) && !known.has(l.trimEnd()));
  return extra ? `"${extra.trimEnd()}" after the heading is not a section of the plugin's developer profile (added by hand?)` : null;
}

/** `text` without its "Your repo" section: the part of a lane developer that is generated. */
export function canon(text) {
  const at = locate(text);
  return at ? text.slice(0, at.start) + text.slice(at.heading) : text;
}

const GOALS = /^( {2}goals:\r?\n)((?: {4}- .*(?:\r?\n|$))+)/m;
const SLUG = /[\w.-]+\/[\w.-]+/g;

/**
 * The goals of a lane developer that tie it to its repo, as the raw YAML items: a goal that names an `owner/repo`
 * ("... with tests in acme/shop only"), which an older flow wrote into the frontmatter. `kept` are the items to carry over
 * (the plugin's own goals are regenerated); `unsure` are those among them that name a repo the "Your repo" section does not
 * mention, so it cannot be derived that they belong to this lane.
 */
export function repoGoalsOf(text, preamble) {
  const block = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1].match(GOALS)?.[2];
  const kept = (block ?? '').split(/\r?\n/).filter((l) => /^ {4}- /.test(l) && l.match(SLUG)).map((l) => l.slice(6));
  return { kept, unsure: kept.filter((g) => !g.match(SLUG).some((slug) => String(preamble).includes(slug))) };
}

/**
 * The `<role>` profile text in the plugin's (Claude Code) format: the base profile's frontmatter (`lane`: the developer's or
 * the migration developer's) with its name, description and `x-brief2app.role` replaced, the preamble, the heading, the
 * role name line for `brief2app lessons` and the base profile's body.
 */
export function render({ role, description, preamble, goals = [], lane = 'developer', baseText = fs.readFileSync(LANES[lane].file, 'utf8') }) {
  const m = baseText.match(FRONTMATTER);
  if (!m) throw new Error(`${LANES[lane].file}: missing frontmatter`);
  const fm = withGoals(m[1], goals)
    .replace(/^name: .*$/m, `name: ${role}`)
    .replace(/^description: .*$/m, `description: ${JSON.stringify(String(description).slice(0, 300))}`)
    .replace(/^ {2}role: .*$/m, `  role: ${role}`);
  return `---\n${fm}\n---\n${String(preamble).trim()}\n\n${LANE_HEADING}\n\nYour role name for \`brief2app lessons\` commands: \`${role}\`.\n\n${m[2]}`;
}

/** The base frontmatter with the repo's goals: each replaces the plugin goal it extends ("... with tests" and "... with tests in acme/shop only"), else is added last. */
function withGoals(fm, goals) {
  const m = fm.match(GOALS);
  if (!m || !goals.length) return fm;
  const items = m[2].replace(/\r?\n$/, '').split(/\r?\n/).map((l) => l.slice(6));
  const out = [...items];
  for (const g of goals) {
    const at = out.findIndex((x) => g.startsWith(x) && g !== x);
    if (at >= 0 && items.includes(out[at])) out[at] = g;
    else if (!out.includes(g)) out.push(g);
  }
  return fm.replace(GOALS, `${m[1]}${out.map((x) => `    - ${x}`).join('\n')}\n`);
}

/** What a lane developer is generated from besides the plugin: its run (the org config it was started with) and the model settings the runtime's export reads. */
export const inputs = ({ run, role, config }) => ({ run: run ?? null, models: config?.agents?.models?.[role] ?? null, tiers: config?.agents?.tiers ?? null });
