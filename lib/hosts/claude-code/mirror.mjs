// opencode files in Claude Code's format, for the runtime mirror (ADR-036): an agent (permissions to tools and
// disallowedTools, via opencode-profile.mjs fromPermissions, never broader than the rules) or a slash command. A
// disabled agent, an agent whose rules leave no tool, or one using opencode's V1 fields (`tools`, `permission`) is not
// converted: the V1 fields mean something else in opencode 2, and Claude Code treats a missing `tools` as every tool.
import { loadDep } from '../../core/setup/deps.mjs';
import { fromPermissions } from '../opencode/profile.mjs';
import { convertCommand, refuse, splitDoc } from '../shared/mirror-text.mjs';

const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const V1_FIELDS = ['tools', 'permission', 'disable', 'maxSteps', 'prompt'];

function agent(text, { name } = {}) {
  let doc;
  try { doc = splitDoc(text); } catch (err) { return refuse(err.message); }
  const { fm, body } = doc;
  if (fm.disabled === true) return refuse('the agent is disabled in opencode');
  const v1 = V1_FIELDS.find((k) => fm[k] !== undefined);
  if (v1) return refuse(`it uses the opencode V1 field "${v1}", which opencode 2 reads differently`);
  if (fm.permissions !== undefined && !Array.isArray(fm.permissions)) return refuse('permissions must be a list of rules');
  const id = fm.name ?? name;
  if (typeof id !== 'string' || !KEBAB.test(id)) return refuse(`the name "${id}" is not a Claude Code agent name (lowercase words joined by hyphens)`);
  if (typeof fm.description !== 'string' || !fm.description) return refuse('an agent needs a description');
  const { tools, disallowedTools, notes, refuse: why } = fromPermissions(Array.isArray(fm.permissions) ? fm.permissions : []);
  if (why) return refuse(why);
  const out = { name: id, description: fm.description, tools: tools.join(', ') };
  if (disallowedTools.length) out.disallowedTools = disallowedTools.join(', ');
  if (Number.isInteger(fm.steps) && fm.steps > 0) out.maxTurns = fm.steps;
  if (fm['x-brief2app']) out['x-brief2app'] = fm['x-brief2app'];
  const dropped = [...Object.keys(fm).filter((k) => !['name', 'description', 'permissions', 'steps', 'x-brief2app'].includes(k)), ...notes];
  return { text: `---\n${loadDep('yaml').stringify(out, { lineWidth: 0 })}---\n${body}`, dropped };
}

/** An opencode file of `kind` ('agent' | 'command') as Claude Code's; `{ text, dropped }` or `{ refuse }`. */
export function fromOpencode(kind, text, opts = {}) {
  if (kind === 'agent') return agent(text, opts);
  if (kind === 'command') return convertCommand(text, { drop: ['model', 'subagent', 'subtask'] });
  return refuse(`${kind} files are not converted`);
}
