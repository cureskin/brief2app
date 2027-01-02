# Runtime adapters: neutral core, Claude Code and opencode adapters

brief2app's core is plain Node CLIs, JSON files and AGENTS.md-style Markdown, so it runs on agent terminals other than Claude Code. Everything specific to one runtime sits behind the host adapter layer in `lib/hosts/` (ADR-024, ADR-040): Claude Code (`lib/hosts/claude-code/`) and opencode (`lib/hosts/opencode/`, ADR-032; guide in [OPENCODE.md](OPENCODE.md)). A host is a thin shim: it turns its tool events into neutral ones, calls the policy engine in `lib/policy/`, and turns the decision back into its own output. Nothing changes for a Claude Code user.

## How the runtime is chosen

`lib/hosts/index.mjs` exports `detect(env)` and `runtime(env)`.

- `B2A_RUNTIME` wins: `claude-code` (alias `claude`), `neutral` or `opencode`. Any other value is an error.
- Otherwise the runtime is `claude-code` when `CLAUDE_PROJECT_DIR` (set for hooks) or `CLAUDECODE` (set in Claude Code's shells) is present, else `opencode` when `OPENCODE=1` or `OPENCODE_SESSION_ID` (set in opencode's shells) is present, and `neutral` when none is. Claude Code is checked first so a shell that shows both (opencode started from a Claude Code terminal) behaves as it always did for a Claude Code user; set `B2A_RUNTIME=opencode` there. The opencode plugin pins `B2A_RUNTIME=opencode` for its own process, and the generated skills put it in front of every `brief2app` call.

| Adapter method | Claude Code (`lib/hosts/claude-code/adapter.mjs`) | Neutral (`lib/hosts/neutral/adapter.mjs`) | opencode (`lib/hosts/opencode/adapter.mjs`) |
|---|---|---|---|
| `capabilities` | `hooks`, `subagentTranscripts`, `workflows`, `worktreeIsolation`, `otel`, `claudeSecurity` when the claude-security plugin is installed, and `ponytail` and `superpowers` when those companion plugins are (all from `<config>/plugins/installed_plugins.json`) | none | `hooks` only: the plugin entry runs the tool and idle guards. No `subagentTranscripts`, `workflows`, `worktreeIsolation`, `otel` or `claudeSecurity` | |
| `projectRoot(cwd)` | `B2A_PROJECT_DIR` (set by the run's `R/bin/b2a` wrapper, ADR-022), else `CLAUDE_PROJECT_DIR`, else the working directory | `B2A_PROJECT_DIR`, else the working directory | same as neutral: `B2A_PROJECT_DIR`, else the working directory | |
| `dataDir()` | `CLAUDE_PLUGIN_DATA`, else `B2A_DATA_DIR` | `B2A_DATA_DIR` | `B2A_DATA_DIR`, else `<XDG_DATA_HOME or ~/.local/share>/opencode/brief2app` | |
| `knownDataDirs()` | `CLAUDE_PLUGIN_DATA` and the `<config>/plugins/data/brief2app*` folders | none | the same default folder as `dataDir()` | | 

`lib/hosts/index.mjs` combines them: `dataDirs()` lists the active runtime's folder, the shared folder (`B2A_SHARED_DIR`, else `B2A_DATA_DIR`, else `~/.brief2app`: engines and their indexes) and every runtime's known folders (a pinned `B2A_DATA_DIR` is searched alone), so what one runtime installed is found by the other (ADR-038).
| `sessionId(explicit)` | `--session`, else `B2A_SESSION`. The skills pass `--session "${CLAUDE_SESSION_ID}"` (a skill text substitution, not an env var) | `--session`, else `B2A_SESSION` | `--session`, else `B2A_SESSION`; never `OPENCODE_SESSION_ID` (a subagent's shell has its own, which would break the lock-owner check). The generated skills pass `--session "$OPENCODE_SESSION_ID"` | |
| `agentProfilesDir(root)` | `<root>/.claude/agents` | `<root>/.brief2app/agents` | `<root>/.opencode/agents` | |
| `transcripts({ root, session })` | `[{ agentId, file }]` of the session's subagent transcripts | `null` (unsupported) | `null` (unsupported): opencode keeps sessions in its own store, the plugin reads them through its API | |
| `usage({ transcript, seen })` | token usage deltas from a transcript | `null`: ledger entries come from `budget record` | `null`: the plugin records usage itself on each session idle (`ctx.session.context`, the message cost and tokens) through `budget-check` | |
| `agentsHealth(opts)` | stalled-subagent check from the transcripts, plus the running-agents registry | registry only: registered agents with no activity for the stale period, as `unknown-liveness` | registry only, with the warning that no agent transcripts exist | |
| `telemetryEnv(tags, { telemetry })` | Claude Code's native OTel export env: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, the OTLP exporter, endpoint and protocol, and `OTEL_RESOURCE_ATTRIBUTES` with `b2a.run`, `b2a.phase`, `b2a.task`, `b2a.role` (ADR-026); `{}` without `telemetry.otlp.endpoint`. Never the headers value | `{}`; `telemetry env` says unsupported | `{}`; `telemetry env` says unsupported | |
| `modelFor(role, { profiles, models, tiers })` | `agents.models[role]`, else `agents.tiers[modelTier]`, else the profile's `model`, else `sonnet`; only Claude model names count, so a tier mapped to another runtime's model falls through | same order, any model name | same order as Claude Code, but only `provider/model[#variant]` names count (a Claude name such as `sonnet` falls through to `inherit`: the agent runs with the session's model) | |
| `headlessArgs({ model, maxBudgetUsd })` | `claude -p` flags: `--model`, and `--max-budget-usd` with the spend left when a limit is set | `null` (unsupported) | `--model <provider/model>` for `opencode run`; no spend cap exists, so `maxBudgetUsd` is ignored (the ledger budget still stops the run) | |
| `exportProfile(text, { models, tiers })` | the profile text as it is | as it is | the profile in opencode's agent format: `mode: subagent`, `permissions` from `tools`, `disallowedTools` and `Bash(...)` patterns, `model` from the tiers, `steps` from `maxTurns`, the `x-brief2app` block kept for per-run profiles (`<repo>-developer`, `compliance-*`) |
| `installBases(root, { global })`, `syncInstall(opts)` | not provided | not provided | the folders `brief2app opencode install` writes into, and one folder's files compared with a fresh plan (up-to-date, stale, hand-edited, orphaned, unchecked) for `agents status` and `agents refresh` (ADR-034). The core calls them only when an adapter has them |

The neutral and Claude Code columns of `exportProfile` are identity: only opencode has a second profile format. `brief2app agents refresh` regenerates a generated profile once per runtime folder in use (`profileTargets` in `lib/hosts/index.mjs`), each through its own `exportProfile`, so a profile that exists under both runtimes is refreshed in both formats; the provenance is a YAML comment line, which every runtime accepts ([AGENT-REFRESH.md](AGENT-REFRESH.md)).

A generated profile is written to the Claude Code and the opencode folder, whichever runtime is active (`writeTargets` in `lib/hosts/index.mjs`, `lib/core/profiles/profile-write.mjs`; the neutral folder only when neutral is active), each in its own format with the same provenance (ADR-036). They are read from every runtime's directory, the active runtime's first, so a profile written under one CLI is found by the other and in a plain terminal (for example a headless gate check).

The two CLI adapters also describe where each reads agents, commands, skills and instructions, for the runtime mirror (`lib/core/setup/runtimes-sync.mjs`, ADR-036):

| Adapter method | Claude Code | opencode |
|---|---|---|
| `layout(root)` | `{ agents, commands, skills, instructions, personalInstructions }`: the Claude Code folders, `CLAUDE.md` and `.claude/CLAUDE.md`, `CLAUDE.local.md` | the opencode folders and `AGENTS.md` |
| `alsoReads()` | none | the Claude Code skills folder, unless `OPENCODE_DISABLE_CLAUDE_CODE` or `_SKILLS` is set |
| `importFile(kind, text, { name, models, tiers })` | an opencode agent or command as Claude Code's (`claude-mirror.mjs`) | a Claude Code agent or command as opencode's (`opencode-mirror.mjs`) |
| `managedFiles(root)`, `dropFromInstall(root, files)`, `setupFiles(root)` | none | the install manifest's files; the manifest without some files, as a migration step; the manifest as a file a migration may touch |

`hosts(env)` in `lib/hosts/index.mjs` returns the two adapters for the mirror and the migrations.

A command whose feature needs a capability the runtime lacks answers `{ supported: false, reason }` with exit 0 instead of failing. Today that is transcript usage for the budget, telemetry export (`telemetry env` prints `{}` and says unsupported) and headless launch flags (`models --role`) (the ledger still works through `budget record` and `budget status`). `agents-health`, and the agents-health part of `watch-prs`, run everywhere: without transcripts they check only the run's registry of running agents (`R/artifacts/agents-running.json`, ADR-022), which is runtime-neutral.

## Claude-only pieces and their neutral fallback

| Claude Code piece | Where | Neutral fallback |
|---|---|---|
| `hooks/hooks.json` and the hook input shape (`tool_name`, `tool_input`, `agent_transcript_path`, `hook_event_name`) | `hooks/` | Not available. The hook scripts are only the Claude entry point: their predicates stay in `lib/` (`lib/core/delivery/agent-health.mjs`, `lib/core/budget/budget.mjs`, `lib/policy/shell/parse.mjs`) so another runtime's plugin can call them. Without hooks, no guard blocks tool calls; the CLI's own checks (gates, plan checks, budgets) still apply. |
| `CLAUDE_PROJECT_DIR`, `CLAUDE_PLUGIN_DATA`, `CLAUDECODE` | `lib/hosts/claude-code/adapter.mjs` | `B2A_PROJECT_DIR`, `B2A_DATA_DIR`, `B2A_RUNTIME` |
| `${CLAUDE_SESSION_ID}` in skill text | `skills/*/SKILL.md` | `--session <id>` or `B2A_SESSION` |
| `${CLAUDE_PLUGIN_ROOT}` and `${user_config.*}` in skills and hooks; `CLAUDE_PLUGIN_OPTION_*` env | `skills/`, `hooks/hooks.json`, `lib/core/config/resolve.mjs` (allowlisted) | Call `bin/brief2app.mjs` by path; pass `--user-org-config` and `--user-self-improve`, or use `BRIEF2APP_ORG_CONFIG` |
| Subagent transcripts (`<config>/projects/<project>/<session>/subagents/agent-*.jsonl`) | `lib/hosts/claude-code/transcripts.mjs` | Not available: `agents-health` checks only the running-agents registry, the budget comes from the ledger only |
| Workflows (`workflows/parallel-review.js`, `workflows/gap-discovery.js`, run by the build skill) | `workflows/` | Not available: the orchestrator runs the same agents itself, as `skills/build/reference/phases.md` describes for a session without workflows |
| `isolation: worktree` in profile frontmatter | `lib/core/profiles/catalog.mjs` (validated only) | brief2app's own worktrees (one per task branch); native isolation is a later optional adapter |
| OTel env (`CLAUDE_CODE_ENABLE_TELEMETRY`, `OTEL_*`, `OTEL_RESOURCE_ATTRIBUTES`) | `lib/hosts/claude-code/adapter.mjs` (`telemetryEnv`), the generic OTLP part in `lib/core/cost/otlp.mjs`; `brief2app telemetry env` | Not available: `telemetry env` prints `{}` and says unsupported; cost comes from the ledger (`budget record`) and `cost report` |
| Cost sources `claude-otel` and `claude-transcript` | `lib/hosts/claude-code/cost/` and `lib/core/cost/` (ADR-026) | `ledger-only`: `telemetry.source: auto` picks it, and an explicit Claude source falls back to it with a reason |
| `claude -p --model … --max-budget-usd …` for headless lanes | `lib/hosts/claude-code/adapter.mjs` (`headlessArgs`) | Not available: `models --role` answers unsupported; the model is still resolved |
| Claude-only plugins, for example claude-security from `anthropics/claude-plugins-official` | `lib/hosts/claude-code/adapter.mjs` (`claudeSecurity` capability); `lib/core/compliance/sarif-map.mjs` `claudeSecurityStatus` with `security.claudeSecurity: auto\|off` | Each is a capability flag, used only under Claude Code and skipped without failing when absent or off. No core step depends on one: the CI scanners' SARIF (ADR-027) is the neutral input, and claude-security's SARIF only adds to it. The companion plugins ponytail and superpowers (ADR-031) only add `init-run` warnings when missing (`lib/core/setup/companions.mjs`, `companions.<name>: recommend\|off`) |
| Companion plugins ponytail and superpowers (ADR-031): which are installed | `lib/hosts/claude-code/adapter.mjs` (`installedPlugins`, the `ponytail` and `superpowers` capabilities); `lib/hosts/opencode/config.mjs` (`configuredPlugins`); `lib/core/setup/companions.mjs` (`detectCompanions`) | opencode: read from the `plugins` lists of its config files and its plugin files; a runtime with no CLI is unknown, which is never counted as installed and counts as missing under `companions.<name>: require` |
| Skill frontmatter: `allowed-tools`, `user_config` | `skills/*/SKILL.md` | Ignored; the host runtime's own permissions apply |
| Profile frontmatter: `tools`, `model`, `effort`, `omitClaudeMd`, `isolation`, `color` and the other native fields | `agents/**`, `lib/core/profiles/catalog.mjs` | Ignored by other runtimes, except `model`, the last fallback of `modelFor`. The `x-brief2app` block (role, tier, `modelTier`, inputs, outputs, budget) is neutral: `agents.tiers` maps `modelTier` to a model for any runtime |
| `.claude-plugin/plugin.json` and `marketplace.json` | packaging | The manifest is read for the version only (`lib/core/setup/deps.mjs`, allowlisted) |

## opencode

What the opencode adapter does with each Claude-only piece (details and install steps in [OPENCODE.md](OPENCODE.md)):

| Claude Code piece | On opencode |
|---|---|
| Hooks (`PreToolUse`, `SubagentStop`, `Stop`, `SessionStart`) | The plugin `opencode/plugin.mjs` (opencode 2.x plugin API) maps `tool.execute.before` to `policy-guard` and `git-guard` (deny by throwing the guard's own message), session idle to `artifact-check` (a failing result goes back to the subagent as a prompt, at most 3 times) and `budget-check` (usage read from the session's messages), and plugin setup to the dependency install. The predicates are the same functions the Claude hooks call (`hooks/scripts/*.mjs`, `lib/infra/deps-install.mjs`). |
| `SubagentStart`/`SubagentStop` events | Not available. A subagent is a child session: its idle is the stop event, its tool calls go through the same `execute.before` hook. |
| Budget warnings in the conversation (`systemMessage`) | Logged only; a blocked run (budget) is enforced by the `subagent` guard. |
| Skills with `allowed-tools`, `${CLAUDE_*}` and `$ARGUMENTS` | `brief2app opencode install` renders them to `.opencode/skills/brief2app-<name>/` with every substitution resolved, plus one `.opencode/commands/brief2app-<name>.md` per skill for the slash command and its arguments. The Claude files are untouched. |
| Agent types `brief2app:<folder>:<role>` | The bare role name (`developer`, `architect`, ...). |
| Profile `tools`, `model`, `effort`, `isolation`, `color` | `permissions` and `model` per the export above; the rest has no opencode equivalent and is dropped from the opencode copy. |
| Workflows, OTel export, claude-security, transcripts | Not available (same fallbacks as neutral). |

Limits: the tool hook is read from opencode's source and probed with the real binary only up to plugin load (`test/opencode-binary.test.mjs`); that a blocked call stays blocked inside a subagent running a model is a human check ([OPENCODE.md](OPENCODE.md#check-that-a-blocked-command-stays-blocked-in-a-subagent)). The opencode 1.x plugin API (`@opencode-ai/plugin`) is not supported.

Proof of a change (ADR-033) is a neutral CLI: `brief2app proof template|publish|check|install` reads and writes run files and calls `gh` only, so it behaves the same under Claude Code, opencode and the neutral runtime. The guard rule that allows `gh extension install github/gh-pr-artifact` and `gh pr-artifact publish|list|view` lives in `lib/policy/rules/gh/pr-artifact.mjs`, which both adapters call; there is no adapter-specific piece.

## The boundary check

`test/core-neutral.test.mjs` fails when a file under `lib/` or `bin/`, other than `lib/hosts/claude-code/`, names a `CLAUDE_` env var, `CLAUDECODE` or a `.claude` path segment, and when a file other than `lib/hosts/opencode/` names an `OPENCODE` env var or a `.opencode` path segment. Each exception is in its allowlist with a reason, matched per line, and the test prints the list. A new Claude Code specific goes into the Claude adapter, with a neutral fallback in `lib/hosts/neutral/adapter.mjs` (or `supported: false`) and a row in the table above.

Code-graph engines (codebase-memory-mcp, codegraph) are neutral CLIs, not adapters (ADR-029, ADR-030): the scripts install and run them under every runtime, and their install and index dirs come from `dataDir()` (`<data dir>/engines/<id>/<version>` and `<id>/index`; else `~/.brief2app/engines`), so the neutral runtime uses `B2A_DATA_DIR`.

## Layout and layers

```
bin/brief2app.mjs, bin/brief2app-opencode.mjs   entries (5 lines each; the second pins the opencode host)
hooks/hooks.json, hooks/scripts/*.mjs           Claude Code hook entries (3 lines each: runClaudeHook('<guard>'))
opencode/server.js, opencode/plugin.mjs         opencode plugin entries
lib/cli/        one module per command (commands/), the registry, generated help, shared helpers
lib/core/       host-neutral domain: run, config, plan, budget, cost, delivery, profiles, project, impact, proof, compliance, improve, setup
lib/policy/     PolicyEvent -> evaluate(event, facts, rules) -> Decision; the rules of every guard (rules/, rules/git/, rules/gh/)
lib/hosts/      one folder per host (claude-code/, opencode/), neutral/ fallbacks, contract.mjs, shared/
lib/infra/      processes, engines, dependency install: what touches the machine
lib/util/       small pure helpers
```

`test/layers.test.mjs` checks the import direction (util, then core, policy, infra, hosts, cli) and keeps a ratcheting list of the imports that still break it; a new exception fails the test, and so does an entry that was fixed but not removed. `test/core-neutral.test.mjs` keeps host names out of the core.

## The guard flow

`toEvent` (host) builds a `PolicyEvent` (`{ kind, tool, toolInput, cwd, projectRoot, agentType, ... }`), `evaluate` (`lib/policy/engine.mjs`) runs the guard's ordered rules against lazily computed facts (`lib/policy/facts.mjs`: the active run, G2, the improvement repos, the cached fork parents), the first rule that answers decides, and `toOutput` (host) renders the decision: Claude Code's `hookSpecificOutput` deny, `{decision:"block"}` for a stop, or `{systemMessage}` for a warning; opencode throws the reason. A rule returns a string or `{ ruleId, action, reason }`; the rule id is logged in the run's `logs/hooks.jsonl`. `test/corpus/guard-decisions.jsonl` replays 1,456 recorded decisions through both hosts and compares the exact reason text.

## Adding a CLI later

No CLI other than Claude Code and opencode is supported today. To add one, in this order:

1. **Adapter.** Add `lib/hosts/<id>/adapter.mjs` with `ID`, `detected(env)` and `create(env)`, and register it in `RUNTIMES` (`lib/hosts/index.mjs`). `create` returns every method of `BASE_METHODS` in `lib/hosts/contract.mjs` (spread `neutral.create(env)` and override what the CLI has: `projectRoot`, `dataDir`, `sessionId`, `agentProfilesDir`, `modelFor`, `defaultTiers`, `headlessArgs`, `exportProfile`, `transcripts`, `usage`, `telemetryEnv`, `agentsHealth`, `knownDataDirs`) and a `capabilities` Set. A capability in `CAPABILITY_METHODS` (`hooks`, `layout`, ...) needs its methods. `test/contract/host-adapter.test.mjs` runs `assertAdapter` over every registered adapter.
2. **Guards.** Write the shim: `toEvent(raw)` to the `PolicyEvent`, `decide` through `decideWith(guard, event, ports)` (ports: `exec`, `env`, `pluginRoot`, `cacheDir`, and for stop events `readTranscript`, `collectUsage`), `toOutput(decision)` to what the CLI reads to deny. No rule changes: the rules never see the host. Add the host's lines to `test/corpus/guard-harness.mjs` so the corpus replays through it.
3. **Content.** Skills, agents and commands are written once in the Claude Code format (ADR-036); the host's mirror renders them (`lib/hosts/<id>/mirror.mjs`, `skills.mjs`, `profile.mjs`). Model names: `defaultTiers()` is the host's own tier map (`{}` when it has none), and `acceptsModel` filters what the CLI can run.
4. **Entry.** If the CLI cannot set an environment variable for the commands its skills run, add `bin/brief2app-<id>.mjs` that pins `B2A_RUNTIME` and calls `main`, as `bin/brief2app-opencode.mjs` does, and render the skill text to call it. Skill text carries no environment prefix.
5. **Boundary.** Add the host's folder names and env vars to `test/core-neutral.test.mjs` (its adapter regexes) so they stay out of the core.
6. **Docs.** A column in the method table above, a section in its own guide, and the limits (what the CLI cannot do).

What a host must not do: write the process environment (`process.env.B2A_RUNTIME = ...`), read a run file itself (the facts do), or decide anything (rules decide; hosts enforce).
