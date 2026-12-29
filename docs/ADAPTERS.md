# Runtime adapters: neutral core, optional Claude Code adapter

brief2app's core is plain Node CLIs, JSON files and AGENTS.md-style Markdown, so it can run on agent terminals other than Claude Code (for example opencode). Everything specific to Claude Code sits behind the runtime adapter layer in `lib/runtime/` (ADR-024). Nothing changes for a Claude Code user.

## How the runtime is chosen

`lib/runtime/index.mjs` exports `detect(env)` and `runtime(env)`.

- `B2A_RUNTIME` wins: `claude-code` (alias `claude`) or `neutral`. Any other value is an error.
- Otherwise the runtime is `claude-code` when `CLAUDE_PROJECT_DIR` (set for hooks) or `CLAUDECODE` (set in Claude Code's shells) is present, and `neutral` when neither is.

| Adapter method | Claude Code (`lib/runtime/claude.mjs`) | Neutral (`lib/runtime/neutral.mjs`) |
|---|---|---|
| `capabilities` | `hooks`, `subagentTranscripts`, `workflows`, `worktreeIsolation`, `otel`, `claudeSecurity` when the claude-security plugin is installed, and `ponytail` and `superpowers` when those companion plugins are (all from `<config>/plugins/installed_plugins.json`) | none |
| `projectRoot(cwd)` | `B2A_PROJECT_DIR` (set by the run's `R/bin/b2a` wrapper, ADR-022), else `CLAUDE_PROJECT_DIR`, else the working directory | `B2A_PROJECT_DIR`, else the working directory |
| `dataDir()` | `CLAUDE_PLUGIN_DATA`, else `B2A_DATA_DIR` | `B2A_DATA_DIR` |
| `sessionId(explicit)` | `--session`, else `B2A_SESSION`. The skills pass `--session "${CLAUDE_SESSION_ID}"` (a skill text substitution, not an env var) | `--session`, else `B2A_SESSION` |
| `agentProfilesDir(root)` | `<root>/.claude/agents` | `<root>/.brief2app/agents` |
| `transcripts({ root, session })` | `[{ agentId, file }]` of the session's subagent transcripts | `null` (unsupported) |
| `usage({ transcript, seen })` | token usage deltas from a transcript | `null`: ledger entries come from `budget record` |
| `agentsHealth(opts)` | stalled-subagent check from the transcripts, plus the running-agents registry | registry only: registered agents with no activity for the stale period, as `unknown-liveness` |
| `telemetryEnv(tags, { telemetry })` | Claude Code's native OTel export env: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, the OTLP exporter, endpoint and protocol, and `OTEL_RESOURCE_ATTRIBUTES` with `b2a.run`, `b2a.phase`, `b2a.task`, `b2a.role` (ADR-026); `{}` without `telemetry.otlp.endpoint`. Never the headers value | `{}`; `telemetry env` says unsupported |
| `modelFor(role, { profiles, models, tiers })` | `agents.models[role]`, else `agents.tiers[modelTier]`, else the profile's `model`, else `sonnet`; only Claude model names count, so a tier mapped to another runtime's model falls through | same order, any model name |
| `headlessArgs({ model, maxBudgetUsd })` | `claude -p` flags: `--model`, and `--max-budget-usd` with the spend left when a limit is set | `null` (unsupported) |

Profiles are written only to the active runtime's `agentProfilesDir`. They are read from every runtime's directory, the active runtime's first, so a profile written under Claude Code is still found when the CLI runs in a plain terminal (for example a headless gate check).

A command whose feature needs a capability the runtime lacks answers `{ supported: false, reason }` with exit 0 instead of failing. Today that is transcript usage for the budget, telemetry export (`telemetry env` prints `{}` and says unsupported) and headless launch flags (`models --role`) (the ledger still works through `budget record` and `budget status`). `agents-health`, and the agents-health part of `watch-prs`, run everywhere: without transcripts they check only the run's registry of running agents (`R/artifacts/agents-running.json`, ADR-022), which is runtime-neutral.

## Claude-only pieces and their neutral fallback

| Claude Code piece | Where | Neutral fallback |
|---|---|---|
| `hooks/hooks.json` and the hook input shape (`tool_name`, `tool_input`, `agent_transcript_path`, `hook_event_name`) | `hooks/` | Not available. The hook scripts are only the Claude entry point: their predicates stay in `lib/` (`lib/agent-health.mjs`, `lib/budget.mjs`, `hooks/scripts/shell-parse.mjs`) so another runtime's plugin can call them. Without hooks, no guard blocks tool calls; the CLI's own checks (gates, plan checks, budgets) still apply. |
| `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_DATA`, `CLAUDECODE` | `lib/runtime/claude.mjs` | `B2A_PROJECT_DIR`, `B2A_DATA_DIR`, `B2A_RUNTIME` |
| `${CLAUDE_SESSION_ID}` in skill text | `skills/*/SKILL.md` | `--session <id>` or `B2A_SESSION` |
| `${CLAUDE_PLUGIN_ROOT}` and `${user_config.*}` in skills and hooks; `CLAUDE_PLUGIN_OPTION_*` env | `skills/`, `hooks/hooks.json`, `lib/resolve-config.mjs` (allowlisted) | Call `bin/brief2app.mjs` by path; pass `--user-org-config` and `--user-self-improve`, or use `BRIEF2APP_ORG_CONFIG` |
| Subagent transcripts (`<config>/projects/<project>/<session>/subagents/agent-*.jsonl`) | `lib/runtime/claude-transcripts.mjs` | Not available: `agents-health` checks only the running-agents registry, the budget comes from the ledger only |
| Workflows (`workflows/parallel-review.js`, `workflows/gap-discovery.js`, run by the build skill) | `workflows/` | Not available: the orchestrator runs the same agents itself, as `skills/build/reference/phases.md` describes for a session without workflows |
| `isolation: worktree` in profile frontmatter | `lib/profiles.mjs` (validated only) | brief2app's own worktrees (one per task branch); native isolation is a later optional adapter |
| OTel env (`CLAUDE_CODE_ENABLE_TELEMETRY`, `OTEL_*`, `OTEL_RESOURCE_ATTRIBUTES`) | `lib/runtime/claude.mjs` (`telemetryEnv`), the generic OTLP part in `lib/cost/otlp.mjs`; `brief2app telemetry env` | Not available: `telemetry env` prints `{}` and says unsupported; cost comes from the ledger (`budget record`) and `cost report` |
| Cost sources `claude-otel` and `claude-transcript` | `lib/cost/` (ADR-026) | `ledger-only`: `telemetry.source: auto` picks it, and an explicit Claude source falls back to it with a reason |
| `claude -p --model … --max-budget-usd …` for headless lanes | `lib/runtime/claude.mjs` (`headlessArgs`) | Not available: `models --role` answers unsupported; the model is still resolved |
| Claude-only plugins, for example claude-security from `anthropics/claude-plugins-official` | `lib/runtime/claude.mjs` (`claudeSecurity` capability); `lib/sarif-map.mjs` `claudeSecurityStatus` with `security.claudeSecurity: auto\|off` | Each is a capability flag, used only under Claude Code and skipped without failing when absent or off. No core step depends on one: the CI scanners' SARIF (ADR-027) is the neutral input, and claude-security's SARIF only adds to it. The companion plugins ponytail and superpowers (ADR-031) only add `init-run` warnings when missing (`lib/companions.mjs`, `companions.<name>: recommend\|off`) |
| Skill frontmatter: `allowed-tools`, `user_config` | `skills/*/SKILL.md` | Ignored; the host runtime's own permissions apply |
| Profile frontmatter: `tools`, `model`, `effort`, `omitClaudeMd`, `isolation`, `color` and the other native fields | `agents/**`, `lib/profiles.mjs` | Ignored by other runtimes, except `model`, the last fallback of `modelFor`. The `x-brief2app` block (role, tier, `modelTier`, inputs, outputs, budget) is neutral: `agents.tiers` maps `modelTier` to a model for any runtime |
| `.claude-plugin/plugin.json` and `marketplace.json` | packaging | The manifest is read for the version only (`lib/deps.mjs`, allowlisted) |

## The boundary check

`test/core-neutral.test.mjs` fails when a file under `lib/` or `bin/`, other than `lib/runtime/claude*.mjs`, names a `CLAUDE_` env var, `CLAUDECODE` or a `.claude` path segment. Each exception is in its allowlist with a reason, matched per line, and the test prints the list. A new Claude Code specific goes into the Claude adapter, with a neutral fallback in `lib/runtime/neutral.mjs` (or `supported: false`) and a row in the table above.

Code-graph engines (codebase-memory-mcp, codegraph) are neutral CLIs, not adapters (ADR-029, ADR-030): the scripts install and run them under every runtime, and their install and index dirs come from `dataDir()` (`<data dir>/engines/<id>/<version>` and `<id>/index`; else `~/.brief2app/engines`), so the neutral runtime uses `B2A_DATA_DIR`.
