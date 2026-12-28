// Claude Code runtime adapter: the one place in lib/ that knows Claude Code's env vars and file layout
// (test/core-neutral.test.mjs enforces this). It starts from the neutral adapter and adds what Claude Code provides:
// CLAUDE_PROJECT_DIR and CLAUDE_PLUGIN_DATA, profiles in <root>/.claude/agents, and subagent transcripts for
// stall detection and token usage. The session id reaches the CLI as `--session "${CLAUDE_SESSION_ID}"`, a skill
// text substitution, so lock ownership still comes only from --session or B2A_SESSION (no env fallback here).
// Claude-only features and plugins (hooks, Workflows, `isolation: worktree`, OTel, claude-security) are optional:
// see docs/ADAPTERS.md for each one's neutral fallback.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as neutral from './neutral.mjs';
import { checkSession, projectTranscriptDir, usageFromTranscript } from './claude-transcripts.mjs';

export const ID = 'claude-code';
export const CAPABILITIES = Object.freeze(['hooks', 'subagentTranscripts', 'workflows', 'worktreeIsolation', 'otel']);
/** The skill text substitution that carries the session id into `--session`. */
export const SESSION_PLACEHOLDER = '${CLAUDE_SESSION_ID}';

/** The claude-security plugin (anthropics/claude-plugins-official), an optional adapter for the security reviewer. */
export const CLAUDE_SECURITY_PLUGIN = 'claude-security';

/**
 * Whether Claude Code has the claude-security plugin installed: an entry `claude-security@<marketplace>` in
 * <config>/plugins/installed_plugins.json. Any read or parse problem means no.
 */
export function claudeSecurityInstalled(env = process.env) {
  const file = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'plugins', 'installed_plugins.json');
  try {
    const plugins = JSON.parse(fs.readFileSync(file, 'utf8'))?.plugins ?? {};
    return Object.keys(plugins).some((k) => k.split('@')[0] === CLAUDE_SECURITY_PLUGIN);
  } catch {
    return false;
  }
}

/** Running under Claude Code: its hooks get CLAUDE_PROJECT_DIR, its shells CLAUDECODE. */
export const detected = (env = process.env) => !!(env.CLAUDE_PROJECT_DIR || env.CLAUDECODE);

export function create(env = process.env) {
  return {
    ...neutral.create(env),
    id: ID,
    // claudeSecurity: the optional claude-security adapter (PR-05), only when the plugin is installed.
    capabilities: new Set([...CAPABILITIES, ...(claudeSecurityInstalled(env) ? ['claudeSecurity'] : [])]),
    // B2A_PROJECT_DIR first: the run's R/bin/b2a wrapper sets it, so the CLI finds the run from any working directory.
    projectRoot: (cwd = process.cwd()) => path.resolve(env.B2A_PROJECT_DIR || env.CLAUDE_PROJECT_DIR || cwd),
    dataDir: () => env.CLAUDE_PLUGIN_DATA || env.B2A_DATA_DIR || undefined,
    agentProfilesDir: (root) => path.join(root, '.claude', 'agents'),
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
  };
}
