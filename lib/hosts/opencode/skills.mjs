// brief2app's skills for opencode. The skills in skills/ are written for Claude Code: they carry Claude Code's text
// substitutions (claude.mjs SKILL_VARS: the plugin root and data folders, the session id, the plugin options and the
// command arguments), which an installed plugin needs to find its own folder. opencode fills none of them, so
// `brief2app opencode install` writes a rendered copy of each skill folder into <opencode dir>/skills/brief2app-<name>/
// with every substitution resolved from the plugin root, data dir and install options, the session id taken from the
// shell variable OPENCODE_SESSION_ID that opencode sets, and the Claude-only frontmatter dropped. One pure renderer, so
// the Claude Code files stay as they are and a new substitution fails the tests instead of reaching a model.
import fs from 'node:fs';
import path from 'node:path';
import { loadDep } from '../../core/setup/deps.mjs';
import { parseFrontmatter } from '../../util/frontmatter.mjs';
import { AGENTS_DIR_IN_TEXT, SKILL_VARS, SKILL_VAR_PATTERN } from '../claude-code/adapter.mjs';
import { hash } from '../../core/profiles/agent-provenance.mjs';
import { INSTALL_MARKER } from './profile.mjs';

/** The id of a rendered skill and its command: `brief2app-<name>`. */
export const skillId = (name) => `brief2app-${name}`;

/** Frontmatter keys opencode reads from a skill (everything else is Claude Code's, `allowed-tools` and `argument-hint`). */
export const SKILL_KEYS = Object.freeze(['description', 'disable-model-invocation']);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ROLE_FOLDERS = 'leadership|customers|research|delivery|review|meta';

/** Single-quote safe: the skills put these values inside '...'. */
function shellValue(value, label) {
  const s = String(value ?? '');
  if (/['\n\r\0]/.test(s)) throw new Error(`${label} must not contain a quote or a line break: ${JSON.stringify(s)}`);
  return s;
}

/**
 * One text file of a skill folder with every Claude Code substitution resolved. `skillsDir` is the folder the rendered
 * skills are written to, so a reference to another skill folder points at its rendered copy. Throws when a
 * substitution is left over, so a new one cannot slip through.
 */
export function renderText(text, { pluginRoot, dataDir, skillsDir, orgConfigPath = '', selfImprove = 'on' }) {
  const org = shellValue(orgConfigPath, 'orgConfigPath');
  const improve = shellValue(selfImprove, 'selfImprove');
  const v = SKILL_VARS;
  const literal = (value) => () => value; // a replacement string would read `$&`, `$1` and `$$` in a path or an option value
  const out = text
    .replaceAll(new RegExp(`${escapeRe(v.pluginRoot)}/skills/([a-z0-9-]+)`, 'g'), (_, name) => path.join(skillsDir, skillId(name)))
    .replaceAll(`B2A_DEPS_DIR="${v.pluginData}"`, `B2A_RUNTIME=opencode B2A_DEPS_DIR="${v.pluginData}"`)
    .replaceAll(v.pluginRoot, literal(pluginRoot))
    .replaceAll(v.pluginData, literal(dataDir))
    .replaceAll(v.sessionId, '$OPENCODE_SESSION_ID')
    .replaceAll(v.orgConfigPath, literal(org))
    .replaceAll(v.selfImprove, literal(improve))
    .replaceAll(v.arguments, '<arguments>')
    .replaceAll(/\/brief2app:([a-z0-9-]+)/g, (_, name) => `/${skillId(name)}`)
    .replaceAll(new RegExp(`brief2app:(?:${ROLE_FOLDERS}):([a-z<>-]+)`, 'g'), '$1')
    .replaceAll(AGENTS_DIR_IN_TEXT, '.opencode/agents/');
  const left = out.match(SKILL_VAR_PATTERN);
  if (left) throw new Error(`skill text still has the Claude Code substitution ${left[0]}: add it to SKILL_VARS in lib/hosts/claude-code/adapter.mjs and to renderText in lib/hosts/opencode/skills.mjs`);
  return out;
}

const notes = (pluginRoot) => fs.readFileSync(path.join(pluginRoot, 'templates', 'opencode', 'skill-notes.md'), 'utf8').trimEnd();

/** SKILL.md for opencode: kept description and invocation flag, the install marker, the runtime notes, the rendered body. */
export function renderSkillMd(text, name, ctx) {
  const { frontmatter, body } = parseFrontmatter(text, `skills/${name}/SKILL.md`);
  const kept = Object.fromEntries(SKILL_KEYS.filter((k) => frontmatter[k] !== undefined).map((k) => [k, frontmatter[k]]));
  const yaml = loadDep('yaml').stringify({ name: skillId(name), ...kept, ...(kept.description ? { description: renderText(kept.description, ctx) } : {}) }, { lineWidth: 0 });
  return `---\n${INSTALL_MARKER}\n${yaml}---\n\n${notes(ctx.pluginRoot)}\n${renderText(body, ctx)}`;
}

/** The slash command that loads a skill and passes its arguments: opencode skills take none themselves. */
export function renderCommand(text, name, ctx) {
  const { frontmatter } = parseFrontmatter(text, `skills/${name}/SKILL.md`);
  const yaml = loadDep('yaml').stringify({ description: renderText(frontmatter.description, ctx) }, { lineWidth: 0 });
  return `---\n${INSTALL_MARKER}\n${yaml}---\nLoad the \`${skillId(name)}\` skill with the skill tool and follow it exactly. Arguments: $ARGUMENTS\n`;
}

function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? listFiles(p) : [p];
  });
}

/**
 * Every file the install writes for the skills: `[{ file, text }]` with absolute paths under `skillsDir` (the skill
 * folders, Markdown rendered) and `commandsDir` (one command per user-invocable skill). Other files in a skill folder are copied as they are.
 */
export function planSkills({ pluginRoot, dataDir, skillsDir, commandsDir, orgConfigPath, selfImprove }) {
  const src = path.join(pluginRoot, 'skills');
  const ctx = { pluginRoot, dataDir, skillsDir, orgConfigPath, selfImprove };
  const context = hash({ pluginRoot, dataDir, skillsDir, orgConfigPath: orgConfigPath ?? null, selfImprove: selfImprove ?? null });
  const template = hash(notes(pluginRoot));
  const plan = [];
  for (const entry of fs.readdirSync(src, { withFileTypes: true }).filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const name = entry.name;
    const skillMd = fs.readFileSync(path.join(src, name, 'SKILL.md'), 'utf8');
    for (const file of listFiles(path.join(src, name))) {
      const rel = path.relative(path.join(src, name), file);
      const text = fs.readFileSync(file, 'utf8');
      const rendered = rel === 'SKILL.md' ? renderSkillMd(text, name, ctx) : file.endsWith('.md') ? renderText(text, ctx) : text;
      plan.push({ file: path.join(skillsDir, skillId(name), rel), text: rendered, kind: 'skill', sources: { source: hash(text), ...(rel === 'SKILL.md' ? { template } : {}), context } });
    }
    plan.push({ file: path.join(commandsDir, `${skillId(name)}.md`), text: renderCommand(skillMd, name, ctx), kind: 'command', sources: { source: hash(skillMd), context } });
  }
  return plan;
}
