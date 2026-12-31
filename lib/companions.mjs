// Companion plugins (ADR-031, amended 2026-12-31): ponytail and superpowers are plugins of the CLI that save developer tokens.
// brief2app never installs or calls them (a plugin cannot install another plugin); the human installs each once. Per org config
// `companions.<name>`: `recommend` (default) warns at init-run and in the onboarding preflight when one is missing, `off` is silent,
// `require` refuses to start or continue (init-run, resume, onboard preflight and init) until it is detected as installed.
// Detection works in both CLIs: Claude Code from its installed plugins, opencode from its plugin config (lib/runtime/opencode-config.mjs).
// A runtime that cannot be asked (no CLI) is unknown: unknown is never counted as installed, and `require` treats it as missing.
import { configuredPlugins } from './runtime/opencode-config.mjs';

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

/**
 * Install steps per companion plugin and runtime, run by the human (a plugin cannot install another). The plugin's defaults: the
 * Claude Code commands are unchanged; opencode's are from the companions' own docs.
 */
export const COMPANION_INSTALL = Object.freeze({
  ponytail: Object.freeze({
    'claude-code': Object.freeze(['/plugin marketplace add DietrichGebert/ponytail', '/plugin install ponytail@ponytail']),
    opencode: Object.freeze(['opencode plugin add @dietrichgebert/ponytail']),
  }),
  superpowers: Object.freeze({
    'claude-code': Object.freeze(['/plugin install superpowers@claude-plugins-official']),
    opencode: Object.freeze(['add "superpowers@git+https://github.com/obra/superpowers.git" to the "plugins" list of ~/.config/opencode/opencode.jsonc (or the project\'s opencode.jsonc); needs opencode 2.0.4 or newer']),
  }),
});

const NAMES = Object.keys(COMPANION_INSTALL);
const RUNTIME_LABEL = { 'claude-code': 'Claude Code', opencode: 'opencode' };
const RESTART = { 'claude-code': 'start a new Claude Code session', opencode: 'restart opencode' };

/** The install steps for one companion in one runtime; with no CLI to name (neutral), every runtime's, each prefixed with its CLI. */
export function installCommands(name, runtimeId) {
  const by = COMPANION_INSTALL[name];
  if (by[runtimeId]) return [...by[runtimeId]];
  return Object.entries(by).flatMap(([id, cmds]) => cmds.map((c) => `${RUNTIME_LABEL[id]}: ${c}`));
}

const OPENCODE_SPEC = { ponytail: /ponytail/i, superpowers: /superpowers/i };

/**
 * Whether each companion plugin is installed in the runtime: `{ ponytail, superpowers }`, each true, false or null (unknown).
 * Claude Code: its installed plugins (the adapter's capabilities). opencode: its plugin config for `directory`; a config file that
 * cannot be parsed makes the ones not found elsewhere unknown. Any other runtime cannot be asked: unknown.
 */
export function detectCompanions(rt = { capabilities: new Set() }, { env = process.env, directory = process.cwd() } = {}) {
  if (rt?.id === 'claude-code') return Object.fromEntries(NAMES.map((n) => [n, !!rt.capabilities?.has(n)]));
  if (rt?.id === 'opencode') {
    const { specs, unreadable } = configuredPlugins({ directory, env });
    return Object.fromEntries(NAMES.map((n) => [n, specs.some((x) => OPENCODE_SPEC[n].test(x)) ? true : unreadable.length ? null : false]));
  }
  return Object.fromEntries(NAMES.map((n) => [n, null]));
}

const modeOf = (config, name) => config?.companions?.[name] ?? 'recommend';

/**
 * Companion plugin status for the onboarding preflight: one entry per plugin with the org's mode (recommend|require|off),
 * whether it is installed (true, false, or null when this runtime cannot tell), the steps to install it in this runtime
 * and, for an installed ponytail in Claude Code, any matcher problem. `missing` lists the recommended or required plugins
 * known not to be installed; `unknown` those whose state could not be read (never counted as installed); `required` the
 * required ones that are not detected (missing or unknown): what blocks the run.
 */
export function companionStatus(config = {}, rt = { capabilities: new Set() }, env = process.env, directory = process.cwd()) {
  const found = detectCompanions(rt, { env, directory });
  const plugins = NAMES.map((name) => {
    const mode = modeOf(config, name);
    const installed = found[name];
    const problem = name === 'ponytail' && installed && rt?.id === 'claude-code' ? matcherProblem(env.PONYTAIL_SUBAGENT_MATCHER) : null;
    return { name, mode, installed, install: installCommands(name, rt?.id), ...(problem ? { matcher: { problem, set: DEVELOPER_MATCHER } } : {}) };
  });
  const wanted = plugins.filter((p) => p.mode !== 'off');
  return {
    plugins,
    missing: wanted.filter((p) => p.installed === false).map((p) => p.name),
    unknown: wanted.filter((p) => p.installed === null && ['claude-code', 'opencode'].includes(rt?.id)).map((p) => p.name),
    required: plugins.filter((p) => p.mode === 'require' && p.installed !== true).map((p) => p.name),
  };
}

/**
 * The refusal for required companions that are not detected, or null when none is missing: names each one with this runtime's
 * install steps and the restart hint. Unknown counts as missing. brief2app installs nothing itself.
 */
export function requiredCompanionsProblem(config = {}, rt = { capabilities: new Set() }, env = process.env, directory = process.cwd()) {
  const status = companionStatus(config, rt, env, directory);
  if (!status.required.length) return null;
  const lines = status.plugins.filter((p) => status.required.includes(p.name)).map((p) => {
    const state = p.installed === null ? `could not be detected in ${RUNTIME_LABEL[rt?.id] ?? 'this runtime'}, so it counts as missing` : 'is not installed';
    return `- ${p.name} ${state}. Install it once: ${p.install.join(' ; ')}`;
  });
  const restart = RESTART[rt?.id] ?? 'start a new session of your CLI';
  return `the org config requires these companion plugins (companions.<name>: require) and brief2app cannot install them itself:\n${lines.join('\n')}\nThen ${restart} and run the same command again. To stop requiring one, set companions.<name> to recommend or off in the org config (${DOC}).`;
}

/** Non-blocking setup warnings for init-run: recommended (and required, with the refusal shown separately) companions that are missing or unreadable. */
export function companionWarnings(config = {}, rt = { capabilities: new Set() }, env = process.env, directory = process.cwd()) {
  if (!['claude-code', 'opencode'].includes(rt?.id)) return [];
  const status = companionStatus(config, rt, env, directory);
  const by = Object.fromEntries(status.plugins.map((p) => [p.name, p]));
  const claude = rt.id === 'claude-code';
  const warnings = [];
  const p = by.ponytail;
  if (p.mode !== 'off') {
    if (p.installed === false) {
      warnings.push(claude
        ? `companion plugin ponytail is not installed (${p.mode === 'require' ? 'required' : 'recommended, not required'}: it cuts developer tokens). Install it once with "/plugin marketplace add DietrichGebert/ponytail" and "/plugin install ponytail@ponytail", then set PONYTAIL_SUBAGENT_MATCHER=${DEVELOPER_MATCHER} (${DOC}); companions.ponytail: off silences this`
        : `companion plugin ponytail is not installed in opencode (${p.mode === 'require' ? 'required' : 'recommended, not required'}: it cuts developer tokens). Install it once with "${p.install[0]}", then restart opencode (${DOC}); companions.ponytail: off silences this`);
    } else if (p.installed === null) {
      warnings.push(`could not tell whether companion plugin ponytail is installed in ${RUNTIME_LABEL[rt.id]} (a config file could not be read); it is not counted as installed (${DOC})`);
    } else if (p.matcher) {
      warnings.push(`ponytail is installed but PONYTAIL_SUBAGENT_MATCHER ${p.matcher.problem}: set it to ${DEVELOPER_MATCHER} in the env block of your Claude Code settings (${DOC})`);
    }
  }
  const sp = by.superpowers;
  if (sp.mode !== 'off') {
    if (sp.installed === false) {
      warnings.push(`companion plugin superpowers is not installed${claude ? '' : ' in opencode'} (${sp.mode === 'require' ? 'required' : 'recommended, not required'}: developers use only its ${SUPERPOWERS_SKILLS.join(', ')} skills). Install it once: ${sp.install.map((c) => (claude ? `"${c}"` : c)).join(' ; ')}${claude ? '' : ', then restart opencode'} (${DOC}); companions.superpowers: off silences this`);
    } else if (sp.installed === null) {
      warnings.push(`could not tell whether companion plugin superpowers is installed in ${RUNTIME_LABEL[rt.id]} (a config file could not be read); it is not counted as installed (${DOC})`);
    }
  }
  return warnings;
}
