// Claude Code runtime adapter: the one place in lib/ that knows Claude Code's env vars and file layout
// (test/core-neutral.test.mjs enforces this). It starts from the neutral adapter and adds what Claude Code provides:
// CLAUDE_PROJECT_DIR and CLAUDE_PLUGIN_DATA, profiles in <root>/.claude/agents, and subagent transcripts for
// stall detection and token usage. The session id reaches the CLI as `--session "${CLAUDE_SESSION_ID}"`, a skill
// text substitution, so lock ownership still comes only from --session or B2A_SESSION (no env fallback here).
// Claude-only features and plugins (hooks, Workflows, `isolation: worktree`, OTel, claude-security, the companion
// plugins ponytail and superpowers) are optional: see docs/ADAPTERS.md for each one's neutral fallback.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as neutral from '../neutral/adapter.mjs';
import { DEFAULT_TIERS } from '../../core/budget/models.mjs';
import { checkSession, projectTranscriptDir, usageFromTranscript } from './transcripts.mjs';
import { otlpEnv } from '../../core/cost/otlp.mjs';

export const ID = 'claude-code';
export const CAPABILITIES = Object.freeze(['hooks', 'subagentTranscripts', 'workflows', 'worktreeIsolation', 'otel']);
/** The skill text substitution that carries the session id into `--session`. */
export const SESSION_PLACEHOLDER = '${CLAUDE_SESSION_ID}';
/**
 * Every text substitution the skills in skills/ use: Claude Code fills them when it loads a skill, so another
 * runtime that serves the same skill files must resolve them itself (lib/hosts/opencode/skills.mjs does).
 */
export const SKILL_VARS = Object.freeze({
  pluginRoot: '${CLAUDE_PLUGIN_ROOT}', pluginData: '${CLAUDE_PLUGIN_DATA}', sessionId: SESSION_PLACEHOLDER,
  orgConfigPath: '${user_config.orgConfigPath}', selfImprove: '${user_config.selfImprove}', arguments: '$ARGUMENTS',
});
/** Any Claude Code skill substitution of the `${...}` kind, to find one a renderer does not know. */
export const SKILL_VAR_PATTERN = /\$\{(?:CLAUDE_[A-Z_]+|user_config\.[A-Za-z]+)\}/;
/** Where the skills say agent profiles live (the Claude adapter's agentProfilesDir under a project). */
export const AGENTS_DIR_IN_TEXT = '.claude/agents/';

/** Model names Claude Code accepts for a subagent or `claude --model` (the same rule as profile validation). */
export const CLAUDE_MODEL = /^(opus|sonnet|haiku|fable|inherit|claude-[a-z0-9-]+(\[[a-z0-9]+\])?)$/;
export const acceptsModel = (model) => CLAUDE_MODEL.test(String(model));

/**
 * Claude Code's native OpenTelemetry export, tagged with the run tags (ADR-026): the standard OTLP env plus
 * CLAUDE_CODE_ENABLE_TELEMETRY (and the beta switch traces need). `{}` when the org config sets no OTLP endpoint.
 * Resource attributes are fixed per process, so in-process subagents share the session's tags.
 */
export function telemetryEnv(tags = {}, { telemetry } = {}) {
  const env = otlpEnv(tags, telemetry);
  if (!Object.keys(env).length) return {};
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    ...(env.OTEL_TRACES_EXPORTER ? { CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1' } : {}),
    ...env,
  };
}

/** `claude -p` flags for a headless lane: the role's model and, when a limit is set, the spend left as a cap. */
export function headlessArgs({ model, maxBudgetUsd } = {}) {
  const args = [];
  if (model && model !== 'inherit' && acceptsModel(model)) args.push('--model', model);
  if (Number.isFinite(maxBudgetUsd) && maxBudgetUsd >= 0) args.push('--max-budget-usd', maxBudgetUsd.toFixed(2));
  return args;
}

/** The claude-security plugin (anthropics/claude-plugins-official), an optional adapter for the security reviewer. */
export const CLAUDE_SECURITY_PLUGIN = 'claude-security';

/** Companion plugins brief2app recommends (ADR-031): capability name -> plugin name. Never required. */
export const COMPANION_PLUGINS = Object.freeze({ ponytail: 'ponytail', superpowers: 'superpowers' });

/**
 * Names of the plugins Claude Code has installed: the entries `<name>@<marketplace>` in
 * <config>/plugins/installed_plugins.json. Any read or parse problem means none.
 */
export function installedPlugins(env = process.env) {
  return readInstalledPlugins(env) ?? new Set();
}

/**
 * The same set, or null when the registry exists but cannot be read or parsed: what is installed is then unknown, not none. A
 * missing registry means none installed.
 */
export function readInstalledPlugins(env = process.env) {
  const file = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'plugins', 'installed_plugins.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return ['ENOENT', 'ENOTDIR'].includes(err?.code) ? new Set() : null;
  }
  try {
    const plugins = JSON.parse(text)?.plugins ?? {};
    return new Set(Object.keys(plugins).map((k) => k.split('@')[0]));
  } catch {
    return null;
  }
}

/** Whether Claude Code has the claude-security plugin installed. */
export const claudeSecurityInstalled = (env = process.env) => installedPlugins(env).has(CLAUDE_SECURITY_PLUGIN);

/**
 * Claude Code's plugin data folders of brief2app, `<config>/plugins/data/brief2app*`: the folder the plugin got when it
 * was installed, which another runtime cannot learn from the environment. A missing folder means none.
 */
export function pluginDataDirs(env = process.env) {
  const base = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'plugins', 'data');
  try {
    return fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory() && /^brief2app(-|$)/.test(e.name)).map((e) => path.join(base, e.name)).sort();
  } catch {
    return [];
  }
}

/** Running under Claude Code: its hooks get CLAUDE_PROJECT_DIR, its shells CLAUDECODE. */
export const detected = (env = process.env) => !!(env.CLAUDE_PROJECT_DIR || env.CLAUDECODE);

export function create(env = process.env) {
  const registry = readInstalledPlugins(env);
  const installed = registry ?? new Set();
  return {
    ...neutral.create(env),
    id: ID,
    // claudeSecurity: the optional claude-security adapter (PR-05), only when the plugin is installed.
    // ponytail, superpowers: the companion plugins (ADR-031), only when installed; nothing depends on them.
    /** Which companion plugins (ADR-031) Claude Code has installed, from its installed-plugins list; null each when that list cannot be read. */
    companionsInstalled: () => Object.fromEntries(Object.entries(COMPANION_PLUGINS).map(([cap, name]) => [cap, registry ? registry.has(name) : null])),
    capabilities: new Set([
      ...CAPABILITIES,
      ...(installed.has(CLAUDE_SECURITY_PLUGIN) ? ['claudeSecurity'] : []),
      ...Object.entries(COMPANION_PLUGINS).filter(([, name]) => installed.has(name)).map(([cap]) => cap),
    ]),
    // B2A_PROJECT_DIR first: the run's R/bin/b2a wrapper sets it, so the CLI finds the run from any working directory.
    projectRoot: (cwd = process.cwd()) => path.resolve(env.B2A_PROJECT_DIR || env.CLAUDE_PROJECT_DIR || cwd),
    dataDir: () => env.CLAUDE_PLUGIN_DATA || env.B2A_DATA_DIR || undefined,
    knownDataDirs: () => [env.CLAUDE_PLUGIN_DATA, ...pluginDataDirs(env)].filter(Boolean),
    agentProfilesDir: (root) => path.join(root, '.claude', 'agents'),
    /** The project folders Claude Code reads agents, commands and skills from, and its instruction files (ADR-036). */
    layout: (root) => ({
      agents: path.join(root, '.claude', 'agents'), commands: path.join(root, '.claude', 'commands'), skills: path.join(root, '.claude', 'skills'),
      instructions: [path.join(root, 'CLAUDE.md'), path.join(root, '.claude', 'CLAUDE.md')], personalInstructions: [path.join(root, 'CLAUDE.local.md')],
    }),
    /** Folders of the other CLI this one reads on its own, as `{ host, kind }`: none (Claude Code reads only its own). */
    alsoReads: () => [],
    /** Files brief2app generated here and owns apart from the mirror: none (its generated agents carry a provenance line). */
    managedFiles: () => new Map(),
    /** No install manifest to rewrite. */
    dropFromInstall: () => null,
    /** Files outside the agent, command and skill folders that a setup migration may touch (lib/core/setup/setup-migrate.mjs): none. */
    setupFiles: () => [],
    /** No package plugin or file-copy install to move between (opencode's, ADR-037). */
    packageActive: () => false,
    copiedInstallRemoval: () => null,
    installStatus: () => null,
    /** Subagent transcripts of a session: [{ agentId, file }] from <config>/projects/<project>/<session>/subagents. */
    transcripts: ({ root, session, transcriptsDir }) => {
      if (!session) return [];
      const dir = path.join(transcriptsDir || projectTranscriptDir(root, env), session, 'subagents');
      let names;
      try { names = fs.readdirSync(dir); } catch { return []; }
      return names.filter((n) => /^agent-.+\.jsonl$/.test(n)).sort()
        .map((n) => ({ agentId: n.replace(/^agent-/, '').replace(/\.jsonl$/, ''), file: path.join(dir, n) }));
    },
    /** Usage deltas of a transcript file not yet counted in `seen` (see usageFromTranscript), or null without one. */
    usage: ({ transcript, seen } = {}) => (transcript && fs.existsSync(transcript) ? usageFromTranscript(fs.readFileSync(transcript, 'utf8'), seen) : null),
    agentsHealth: (opts) => checkSession({ env, ...opts }),
    telemetryEnv,
    /** Like the neutral modelFor, but only Claude model names count: a tier mapped to another runtime's model is skipped. */
    defaultTiers: () => DEFAULT_TIERS,
    modelFor: (role, opts = {}) => neutral.modelFor(role, { ...opts, accept: acceptsModel, defaults: DEFAULT_TIERS }),
    headlessArgs,
  };
}
