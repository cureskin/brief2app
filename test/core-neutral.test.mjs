// Boundary check of the runtime adapter layer (docs/ADAPTERS.md): outside lib/hosts/claude-code/, the core
// (lib/ and the CLI in bin/) must not name Claude Code's env vars or config folders, and outside
// lib/hosts/opencode/ it must not name opencode's (OPENCODE, OPENCODE_*, the .opencode folder). Each exception
// is listed below with its reason, matched per line, so a new reference in an allowlisted file still fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './helpers.mjs';

// CLAUDE_* env vars, CLAUDECODE, and a `.claude` path segment (.claude/, '.claude', ~/.claude, .claude-plugin).
// The look-behind skips host names such as code.claude.com; CLAUDE.md is a repo file name, not a runtime path.
const FORBIDDEN = /CLAUDE_|\bCLAUDECODE\b|(?<!\w)\.claude\b/;
const ADAPTER = /^lib\/hosts\/claude-code\/.*\.mjs$/;
// opencode: its env vars (OPENCODE, OPENCODE_SESSION_ID) and its config folder (.opencode/). The word opencode alone is fine.
const FORBIDDEN_OPENCODE = /\bOPENCODE\b|OPENCODE_|(?<!\w)\.opencode\b/;
const ADAPTER_OPENCODE = /^lib\/hosts\/opencode\/.*\.mjs$/;
const SCANNED = ['lib', 'bin'];

const ALLOWLIST = [
  { file: 'lib/core/setup/deps.mjs', line: /'\.claude-plugin', 'plugin\.json'/, reason: 'the plugin manifest (.claude-plugin/plugin.json) is the package format; reading its version is runtime-independent' },
  { file: 'lib/core/setup/deps.mjs', line: /npm ci --omit=dev --prefix "\$CLAUDE_PLUGIN_DATA"/, reason: 'install hint for the Claude-only SessionStart install hook; elsewhere npm ci in the plugin root provides the dependencies' },
  { file: 'lib/core/improve/improve-target.mjs', line: /\.claude-plugin/, reason: 'self-improvement targets the plugin repo, whose manifest lives in .claude-plugin/' },
  { file: 'lib/cli/commands/internal/ci.mjs', line: /'\.claude-plugin', 'marketplace\.json'/, reason: 'ci release-check reads the plugin marketplace manifest of this repo' },
  { file: 'lib/core/project/workspace.mjs', line: /\.claude-plugin/, reason: 'a checkout of the plugin repo is recognised by its manifest (.claude-plugin/plugin.json), the package format under any runtime' },
  { file: 'lib/core/project/repo-facts.mjs', line: /\\\.claude\\\/rules/, reason: 'a fact about an onboarded repo (its existing .claude/rules files), recorded the same under any runtime' },
  { file: 'lib/core/project/project-profile.mjs', line: /^ \* \.claude\/rules, plain Markdown for any agent\)/, reason: 'doc comment: generated rules use the paths: frontmatter of .claude/rules, as plain Markdown for any agent' },
  { file: 'lib/hosts/opencode/adapter.mjs', line: /OPENCODE_DISABLE_CLAUDE_CODE/, reason: 'opencode\'s own switches (named after Claude Code) that stop it reading Claude Code\'s skills folder: the one place that needs both names, since the mirror then copies those skills (ADR-036)' },
  { file: 'lib/core/config/resolve.mjs', line: /env\.CLAUDE_PLUGIN_OPTION_(ORGCONFIGPATH|SELFIMPROVE)\b/, reason: 'fallback for Claude plugin userConfig options; the skills pass the same values as --user-org-config and --user-self-improve, the neutral path' },
];

function files(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) return files(rel);
    return /\.(mjs|js)$/.test(e.name) ? [rel] : [];
  });
}

/** Every line outside its runtime's adapter that names a runtime specific: [{ file, lineNo, text, allowed }]. */
function findings() {
  const out = [];
  for (const file of SCANNED.flatMap(files)) {
    fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').forEach((text, i) => {
      const hit = (!ADAPTER.test(file) && FORBIDDEN.test(text)) || (!ADAPTER_OPENCODE.test(file) && FORBIDDEN_OPENCODE.test(text));
      if (!hit) return;
      const allowed = ALLOWLIST.find((a) => a.file === file && a.line.test(text));
      out.push({ file, lineNo: i + 1, text: text.trim(), allowed });
    });
  }
  return out;
}

test('the forbidden pattern catches Claude Code specifics and nothing else', () => {
  for (const s of ['env.CLAUDE_PROJECT_DIR', "path.join(root, '.claude', 'agents')", '~/.claude/projects', '<root>/.claude/agents', "'.claude-plugin'", 'env.CLAUDECODE']) {
    assert.ok(FORBIDDEN.test(s), s);
  }
  for (const s of ['code.claude.com/docs', 'CLAUDE.md', 'claudeRules', "'./runtime/claude-transcripts.mjs'", 'Claude Code']) {
    assert.ok(!FORBIDDEN.test(s), s);
  }
  assert.ok(ADAPTER.test('lib/hosts/claude-code/adapter.mjs') && ADAPTER.test('lib/hosts/claude-code/transcripts.mjs'));
  assert.ok(!ADAPTER.test('lib/hosts/neutral/adapter.mjs') && !ADAPTER.test('lib/hosts/opencode/x.mjs'));
});

test('the opencode pattern catches opencode specifics and nothing else', () => {
  for (const s of ['env.OPENCODE', 'env.OPENCODE_SESSION_ID', "path.join(root, '.opencode', 'agents')", '<root>/.opencode/agents']) {
    assert.ok(FORBIDDEN_OPENCODE.test(s), s);
  }
  for (const s of ['opencode', 'RUNTIMES.opencode', "'./runtime/opencode-profile.mjs'", 'opencode.ai/docs', 'opencodeInstall', 'the opencode runtime']) {
    assert.ok(!FORBIDDEN_OPENCODE.test(s), s);
  }
  assert.ok(ADAPTER_OPENCODE.test('lib/hosts/opencode/adapter.mjs') && ADAPTER_OPENCODE.test('lib/hosts/opencode/plugin.mjs'));
  assert.ok(!ADAPTER_OPENCODE.test('lib/hosts/neutral/adapter.mjs') && !ADAPTER_OPENCODE.test('lib/hosts/claude-code/adapter.mjs'));
});

test('core files name no Claude Code env var or folder outside the adapter (allowlist printed)', (t) => {
  const found = findings();
  for (const a of ALLOWLIST) t.diagnostic(`allowed: ${a.file}: ${a.reason}`);
  const violations = found.filter((f) => !f.allowed);
  assert.deepEqual(violations.map((v) => `${v.file}:${v.lineNo}: ${v.text}`), [],
    'move the Claude Code specific into lib/hosts/claude-code/adapter.mjs (or add an allowlist entry with its reason)');
  const stale = ALLOWLIST.filter((a) => !found.some((f) => f.allowed === a));
  assert.deepEqual(stale.map((a) => `${a.file}: ${a.line}`), [], 'allowlist entries that no longer match anything');
});
