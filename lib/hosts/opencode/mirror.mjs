// Claude Code files in opencode's format, for the runtime mirror (ADR-036): an agent (tools to permissions, via
// opencode-profile.mjs) or a slash command. Only what keeps the file's rights and meaning is converted; a field that limits
// the agent and has no opencode equivalent (hooks, permissionMode, isolation) or a deny rule opencode would not match is a
// reason to refuse, never silently dropped. Fields that only tune the host (effort, color, model names) are dropped and listed.
import { parseFrontmatter } from '../../util/frontmatter.mjs';
import { check, exportProfile, matches, toPermissions } from './profile.mjs';
import { convertCommand, refuse, splitDoc } from '../shared/mirror-text.mjs';

const CARRIED = ['name', 'description', 'tools', 'disallowedTools', 'maxTurns', 'x-brief2app'];
const LIMITS = Object.freeze({
  hooks: 'its hooks restrict the agent and opencode has no equivalent',
  permissionMode: 'its permissionMode restricts the agent and opencode has no equivalent',
  isolation: 'its isolation (worktree) has no opencode equivalent',
});

const entries = (value) => (typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : []).map((e) => String(e).trim()).filter(Boolean);

/** The reason a Claude Code `tools` / `disallowedTools` pair cannot be turned into opencode rules without widening them, or null. */
function toolProblem(fm) {
  for (const e of entries(fm.disallowedTools)) {
    const m = e.match(/^([A-Za-z]+)(?:\((.*)\))?$/);
    if (!m) return `disallowedTools entry "${e}" is not a tool name`;
    const [, tool, pattern] = m;
    if (!['Bash', 'Agent'].includes(tool) && pattern !== undefined) return `disallowedTools "${e}" is a path rule, whose pattern syntax opencode does not share`;
    if (tool === 'Bash' && /:\*/.test(pattern ?? '')) return `disallowedTools "${e}" uses the prefix form (:*), which opencode would not match`;
    if (!toPermissions(undefined, e).permissions.length) return `disallowedTools "${e}" is a tool opencode has no permission for`;
  }
  return null;
}

function agent(text, { models, tiers } = {}) {
  let doc;
  try { doc = splitDoc(text); } catch (err) { return refuse(err.message); }
  const { fm } = doc;
  if (matches(fm)) return refuse('it is already in opencode\'s format');
  if (typeof fm.name !== 'string' || !fm.name) return refuse('an agent needs a name');
  if (typeof fm.description !== 'string' || !fm.description) return refuse('an agent needs a description');
  for (const [key, why] of Object.entries(LIMITS)) if (fm[key] !== undefined) return refuse(why);
  const problem = toolProblem(fm);
  if (problem) return refuse(problem);
  const exported = exportProfile(text, { models, tiers });
  const out = parseFrontmatter(exported).frontmatter;
  const errors = check(out, fm.name);
  if (errors.length) return refuse(errors[0]);
  const dropped = Object.keys(fm).filter((k) => !CARRIED.includes(k) && !(k === 'model' && out.model));
  return { text: exported, dropped };
}

/** A Claude Code file of `kind` ('agent' | 'command') as opencode's; `{ text, dropped }` or `{ refuse }`. */
export function fromClaude(kind, text, opts = {}) {
  if (kind === 'agent') return agent(text, opts);
  if (kind === 'command') return convertCommand(text, { drop: ['argument-hint', 'allowed-tools', 'model', 'disable-model-invocation'] });
  return refuse(`${kind} files are not converted`);
}
