// Companion plugins (ADR-031): ponytail and superpowers are optional Claude Code plugins that save developer tokens.
// brief2app never installs, requires or calls them (a plugin cannot install another plugin); init-run only warns
// when one the org recommends (companions.<name>: recommend, the default) is missing or ponytail is not scoped to the
// developer agents. The Claude adapter reports the installed ones as capabilities; other runtimes never warn.

/** PONYTAIL_SUBAGENT_MATCHER for the developer agents: brief2app:delivery:developer and the generated <repo>-developer. */
export const DEVELOPER_MATCHER = '(^|[:-])developer$';

/** The only superpowers skills the developer profiles name. */
export const SUPERPOWERS_SKILLS = Object.freeze(['test-driven-development', 'systematic-debugging', 'verification-before-completion']);

const DEVELOPER_TYPES = ['brief2app:delivery:developer', 'shop-api-developer'];
const OTHER_TYPES = ['brief2app:review:code-reviewer', 'brief2app:delivery:devops-release', 'brief2app:leadership:technical-program-manager'];
const DOC = 'docs/ORG-SETUP.md, "Companion plugins"';

/**
 * Why a PONYTAIL_SUBAGENT_MATCHER value does not scope ponytail to the developers, or null when it does. ponytail
 * tests it unanchored and case-insensitive against the subagent's agent_type, and an invalid one injects everywhere.
 */
export function matcherProblem(matcher) {
  if (!matcher) return 'is not set, so ponytail injects its rules into every subagent, reviewers included';
  let re;
  try { re = new RegExp(matcher, 'i'); } catch { return 'is not a valid regex, so ponytail injects its rules into every subagent'; }
  const missed = DEVELOPER_TYPES.filter((t) => !re.test(t));
  if (missed.length) return `does not match the developer agent type ${missed[0]}`;
  const extra = OTHER_TYPES.filter((t) => re.test(t));
  if (extra.length) return `also matches ${extra[0]}, which is not a developer`;
  return null;
}

/** Install commands for the companion plugins, run by the human in Claude Code (a plugin cannot install another). */
export const COMPANION_INSTALL = Object.freeze({
  ponytail: Object.freeze(['/plugin marketplace add DietrichGebert/ponytail', '/plugin install ponytail@ponytail']),
  superpowers: Object.freeze(['/plugin install superpowers@claude-plugins-official']),
});

/**
 * Companion plugin status for the onboarding preflight: one entry per plugin with the org's mode (recommend|off),
 * whether it is installed, the commands to install it and, for an installed ponytail, any matcher problem.
 * `missing` lists the recommended plugins that are not installed: the ones to offer the human before onboarding.
 * Outside Claude Code nothing is detectable, so nothing is reported missing.
 */
export function companionStatus(config = {}, rt = { capabilities: new Set() }, env = process.env) {
  const claude = rt?.id === 'claude-code';
  const plugins = Object.keys(COMPANION_INSTALL).map((name) => {
    const mode = config?.companions?.[name] ?? 'recommend';
    const installed = claude ? !!rt.capabilities?.has(name) : null;
    const problem = name === 'ponytail' && installed ? matcherProblem(env.PONYTAIL_SUBAGENT_MATCHER) : null;
    return { name, mode, installed, install: [...COMPANION_INSTALL[name]], ...(problem ? { matcher: { problem, set: DEVELOPER_MATCHER } } : {}) };
  });
  const missing = plugins.filter((p) => p.mode === 'recommend' && p.installed === false).map((p) => p.name);
  return { plugins, missing };
}

/** Non-blocking setup warnings for init-run: [] unless the runtime is Claude Code. */
export function companionWarnings(config = {}, rt = { capabilities: new Set() }, env = process.env) {
  if (rt?.id !== 'claude-code') return [];
  const mode = (name) => config?.companions?.[name] ?? 'recommend';
  const has = (cap) => !!rt.capabilities?.has(cap);
  const warnings = [];
  if (mode('ponytail') === 'recommend') {
    if (!has('ponytail')) {
      warnings.push(`companion plugin ponytail is not installed (recommended, not required: it cuts developer tokens). Install it once with "/plugin marketplace add DietrichGebert/ponytail" and "/plugin install ponytail@ponytail", then set PONYTAIL_SUBAGENT_MATCHER=${DEVELOPER_MATCHER} (${DOC}); companions.ponytail: off silences this`);
    } else {
      const problem = matcherProblem(env.PONYTAIL_SUBAGENT_MATCHER);
      if (problem) warnings.push(`ponytail is installed but PONYTAIL_SUBAGENT_MATCHER ${problem}: set it to ${DEVELOPER_MATCHER} in the env block of your Claude Code settings (${DOC})`);
    }
  }
  if (mode('superpowers') === 'recommend' && !has('superpowers')) {
    warnings.push(`companion plugin superpowers is not installed (recommended, not required: developers use only its ${SUPERPOWERS_SKILLS.join(', ')} skills). Install it once with "/plugin install superpowers@claude-plugins-official" (${DOC}); companions.superpowers: off silences this`);
  }
  return warnings;
}
