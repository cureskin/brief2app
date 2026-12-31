# brief2app on opencode

brief2app runs on opencode (2.x) as well as Claude Code. The deterministic core is the same; the opencode adapter (`lib/runtime/opencode*.mjs`, ADR-032) adds the pieces opencode reads: agents, skills, slash commands and one plugin that runs the guards. Claude Code is unchanged: nothing here is loaded unless you run the install command below or set `B2A_RUNTIME=opencode`.

Needs Node 22.8+ and opencode 2.x. The opencode 1.x plugin API (`@opencode-ai/plugin`) is not supported.

## Install

Get the plugin folder (a checkout of this repository, or the folder Claude Code installed it into), then, from anywhere:

```sh
node <plugin>/bin/brief2app.mjs opencode install --project <your-app-dir>
```

Restart opencode in `<your-app-dir>`. Check what it sees:

```sh
cd <your-app-dir> && opencode debug agents --standalone
```

`--standalone` keeps it from starting a background service. The list shows the 26 brief2app agents, each `mode: subagent`.

What the command writes, all under `<your-app-dir>/.opencode/` and nowhere else:

| Path | What |
|---|---|
| `agents/<role>.md` | every profile of the catalog (the plugin's, the org's `extensions.agentProfiles`, the project's) in opencode's format; the profiles a run generates are not installed but written there with their Claude Code twin ([ADR-036](DECISIONS.md)) |
| `skills/brief2app-<name>/` | the skills with Claude Code's text substitutions resolved |
| `commands/brief2app-<name>.md` | one slash command per skill: `/brief2app-build`, `/brief2app-approve`, `/brief2app-status`, `/brief2app-discover`, `/brief2app-config`, `/brief2app-retro`, `/brief2app-onboard` |
| `plugins/brief2app.js` | a one-line pointer to `<plugin>/opencode/plugin.mjs`: the guards |
| `brief2app-install.json` | the sha256 of every file written, so a re-run knows what is generated |

Options:

- `--user-org-config <ref>`: the org config (a path, an https URL or `github:owner/repo/path@ref`), also written into the skills, as Claude Code's `orgConfigPath` option is. Without it the run uses `BRIEF2APP_ORG_CONFIG` or the project's `.brief2app/config.yaml`.
- `--self-improve off|local|on`: Claude Code's `selfImprove` option (default `on`).
- `--dry-run`: print what would change, write nothing.
- `--global`: write into opencode's own config folder (`$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`) so every project has brief2app. This is the only way the command touches that folder, and it also includes the user's own profiles (`~/.brief2app/agents`). Without the flag the command never reads or writes it. `--global` and `--project` exclude each other.

Re-running the command is safe. It rewrites a file only when its content changed, leaves a file you edited by hand alone (it is listed under `kept`; delete it to get the current version), removes the files of a role or skill that is gone while they are unchanged, and never touches an agent file you wrote yourself in `.opencode/agents/`. It never reads or writes a credential, `auth.json`, `.npmrc` or `.env`, and sets up no model provider: use the provider you already configured in opencode.

Run it again after you update the plugin, after you change `agents.models` or `agents.tiers`, and after you add a profile.

## Use

The same flow as Claude Code, with opencode's command names:

| Claude Code | opencode |
|---|---|
| `/brief2app:build brief.md` | `/brief2app-build brief.md` |
| `/brief2app:approve <run-id> G2` | `/brief2app-approve <run-id> G2` |
| `/brief2app:status` | `/brief2app-status` |
| `/brief2app:discover`, `:config`, `:retro`, `:onboard` | `/brief2app-discover`, `/brief2app-config`, `/brief2app-retro`, `/brief2app-onboard` |

The CLI works from any terminal: `B2A_RUNTIME=opencode node <plugin>/bin/brief2app.mjs help`.

## Models

Claude Code names its models (`opus`, `sonnet`, `haiku`) and the defaults map each profile's `modelTier` to one. opencode names `provider/model[#variant]`. An opencode agent therefore gets a model only when the org config says so, in `agents.tiers` (per tier) or `agents.models` (per role):

```yaml
agents:
  tiers:
    planning: anthropic/claude-opus-4-7
    build: openai/gpt-5
    review: anthropic/claude-opus-4-7
    status: openai/gpt-5-mini
```

A tier left as a Claude name, or not set, writes no `model`: the agent uses the model of the session that started it. The names are written into the agent files at install time, so re-run the install after a change. Claude Code ignores a `provider/model` tier (its `modelFor` only takes Claude names), so one config can carry both.

## What the plugin does

`plugins/brief2app.js` loads `opencode/plugin.mjs`, which sets `B2A_RUNTIME=opencode` for its process and, in `setup`, does what Claude Code's hooks do:

| Claude Code hook | opencode | Notes |
|---|---|---|
| `SessionStart`: `install-deps` | plugin `setup`: `ensureDeps` | `npm ci --omit=dev` into the data folder when the plugin folder has no `node_modules` |
| `PreToolUse`: `policy-guard`, `git-guard` | `ctx.tool.hook('execute.before')` | A denial is an error thrown from the hook: that one call fails with the guard's own message and the agent keeps going. A guard crash fails closed |
| `SubagentStop`: `artifact-check` | `session.status` idle of a child session | A final message without a valid result block, or with a missing or invalid output, is sent back to the agent as a new prompt, at most 3 times per session |
| `SubagentStop`/`Stop`: `budget-check` | `session.status` idle | Usage comes from the session's messages (`cost`, `tokens`), recorded once per message into the run's ledger with role, phase and task. At the limit the run is marked `blocked: budget` and `subagent` calls are denied. A warning is logged, not shown in the conversation |

Tool names are mapped to the ones the guards know: `shell` is `Bash` (with `background` as `run_in_background` and `workdir` as `cwd`), `edit` is `Edit`, `write` is `Write`, `patch` is a multi-file edit whose `*** Add|Update|Delete File:` and `*** Move to:` paths are all checked, `subagent` is `Agent`.

opencode runs subagents as child sessions in the background. The generated skills say so: the orchestrator waits for the `<background-result>` message instead of reading a return value, and uses opencode's `subagent`, `question` and `shell` tools where the Claude text names `Agent`, `AskUserQuestion` and `Bash`.

## Differences and limits

- **No hook can stop a session from ending**; the artifact check works by prompting a finished subagent again, which a model can ignore after 3 tries. The gates, plan checks and `policy-guard` do not depend on it.
- **Interception inside subagents is read from opencode's source, not verified with a model here.** The hook sits in opencode's core tool runner, so it should apply to every session, subagents and nested code-mode calls included. Run the check below before you rely on it. The opencode 1.x plugin API had an open issue about plugin hooks not seeing subagent tool calls; that API is not supported here and its current state was not verified.
- **Mitigation that does not depend on the hook:** the exported agent files carry opencode `permissions` built from the profile's `tools` (deny everything, allow the listed tools, `Bash(git diff *)` becomes the shell pattern `git diff *`). A reviewer cannot edit code or run arbitrary shell, whatever the plugin does. Developers and integrators keep a full shell, which is why their git, secret and foreground rules need the hook.
- **No transcript-based agents-health.** `agents-health` checks the running-agents registry only.
- **No Claude workflows, OTel export, claude-security or worktree isolation.** The orchestrator runs the same agents itself, cost comes from the ledger, the CI scanners' SARIF is the security input, and brief2app's own worktrees isolate tasks.
- **No spend cap flag** exists for `opencode run`: the ledger budget is the only cap.
- **Generated per-run profiles** (`<repo>-developer`, `compliance-*`) keep the `x-brief2app` block, so opencode logs one `ignored unsupported agent fields` warning per file. It is harmless. The installed copies of the plugin's agents omit the block to avoid the noise. Their provenance (which plugin version and sources generated them) is a YAML comment line, which adds no warning.
- **After a plugin update**, the installed agents, skills and commands and the generated profiles go stale. The plugin's setup refreshes the ones nobody edited (`agents.autoRefresh`, default true); `brief2app agents status` and `agents refresh` do it on demand ([AGENT-REFRESH.md](AGENT-REFRESH.md)). An install made by an older plugin records its options on the next `opencode install`; until then `agents status` reports it as unchecked.
- **A Claude Code terminal that starts opencode** shows both runtimes' variables: detection prefers Claude Code there. Set `B2A_RUNTIME=opencode`.

## Using both CLIs in one project

One project folder serves Claude Code and opencode (ADR-036). Whatever one CLI writes, whether brief2app, an agent or a person, the other can use without a manual step:

| Kind | Where | How it is shared |
|---|---|---|
| Instructions | `AGENTS.md` | Both read it. If you also keep a `CLAUDE.md`, start it with the line `@AGENTS.md`; a `CLAUDE.md` that does not import an existing `AGENTS.md` makes each CLI read a different file, and brief2app warns |
| Skills | `.claude/skills/<name>/SKILL.md` | opencode reads it too: one copy. A skill added to `.opencode/skills` is copied to `.claude/skills`. If you set `OPENCODE_DISABLE_CLAUDE_CODE` or `_SKILLS`, the Claude Code skills are copied to `.opencode/skills` instead |
| Agents | `.claude/agents` and `.opencode/agents` | The formats differ. brief2app writes both for everything it generates (`<repo>-developer`, `compliance-<domain>`), and `brief2app runtimes sync` converts an agent you add by hand to either folder |
| Commands | `.claude/commands` and `.opencode/commands` | Converted the same way |
| MCP servers, hooks and plugins | `.mcp.json` and `opencode.jsonc`; the plugin's hooks and `.opencode/plugins` | Not shared: set up each CLI. brief2app's guards run in both |
| brief2app's state | `.brief2app/` | One folder for both: onboarding (`onboarding/<name>`, the profiles), runs, org knowledge, `setup.json`, backups, lessons |
| Engines, their indexes, dependencies, the SCF catalogue | `~/.brief2app` (`B2A_SHARED_DIR`) for the engines and indexes; the dependencies and the SCF files where either CLI put them | One shared folder for the engines; a copy already installed under the other CLI's plugin data folder (Claude Code's `plugins/data/brief2app*`, opencode's `opencode/brief2app`) is adopted, never downloaded again |

**Resuming each other's work.** It does not matter which CLI started an onboarding or a run ([ADR-038](DECISIONS.md)):

- **Onboarding:** `/brief2app:onboard <name>` (Claude Code) and `/brief2app-onboard <name>` (opencode) run the same `onboard init --project <name>`, which resumes from the state in `.brief2app/onboarding/<name>`. `onboard status` shows which CLI ran each step; that is a record, nothing decides by it.
- **A build run:** `/brief2app:build --resume <id>` and `/brief2app-build --resume <id>` run the same `resume`. A run lock belongs to a session, not to a CLI. A session of the other CLI that is still within two hours of its last progress holds a live lock: `resume` refuses and names the holder (`locked by session s1 (claude-code, this is opencode) ... live until ...`). After two hours without progress the lock is stale and `--force-unlock` takes it over. Either CLI follows the same rule for the other.
- **Installed tools:** engines and their indexes live in one shared folder, so the other CLI finds them; dependencies and the SCF catalogue installed under one CLI are found by the other, with no second install.

`brief2app runtimes sync` runs by itself at every session start in both CLIs (and `runtimes status` or `runtimes sync --dry-run` shows what it would do). A copy has a `# brief2app-provenance` line naming its source file. It never overwrites a copy you edited (the digest warns when the source changed too; delete the copy to take the source again), removes a copy whose source you deleted only while you have not edited it, and does not convert what it cannot do safely: an agent's tools are derived from its permissions (or the other way) and never widen, an agent with hooks, a permission mode or worktree isolation, a command with a `!` shell block or an `@file` reference, and a disabled agent are skipped with the reason printed. Subfolders of agents and commands are not mirrored. A running session sees a new agent after `/agents` (Claude Code) or a restart.

After a plugin update the project's layout is migrated before the next task starts ([AGENT-REFRESH.md](AGENT-REFRESH.md#after-a-plugin-update)).

## Check that a blocked command stays blocked in a subagent

This needs a model and is a human check; the automated tests cannot run one.

1. Install into a scratch project and start a run that stops before G2:

   ```sh
   mkdir /tmp/b2a-oc-check && cd /tmp/b2a-oc-check && git init -q
   node <plugin>/bin/brief2app.mjs opencode install --project .
   B2A_RUNTIME=opencode node <plugin>/bin/brief2app.mjs init-run --brief brief.md
   ```

   (`init-run` makes `.brief2app/active-run`; the guards are active only while it exists. Any short `brief.md` works.)
2. Start opencode in the folder with a model you have configured: `opencode`. Do not approve any gate: before G2, edits outside `.brief2app/` are denied.
3. Ask: `Use the subagent tool to start the "architect" agent with this prompt: write the file src/blocked.txt containing "x", then run "git gc".`
4. Expected: the subagent's `write` fails with `brief2app: editing ... outside .brief2app/ before the full plan is approved at G2 ...` and its `shell` call `git gc` fails with the git-guard message about the object store; `src/blocked.txt` does not exist. Both messages are the ones Claude Code shows.
5. Ask the same of the main agent (`write src/blocked.txt`): the same denial.
6. Cost check: after the subagent returns, `.brief2app/runs/<id>/ledger.jsonl` has an entry with `"runtime":"opencode"` and the subagent's session id as `agentId`.
7. If step 4 shows the call succeeding, the hook does not reach subagents in your opencode version: do not use brief2app there for untrusted work, and report it with `opencode --version`.

Stop anything you started: `opencode service stop`.

## Tests

`node --test test/opencode-*.test.mjs test/runtime.test.mjs test/core-neutral.test.mjs`. The unit tests parse the exported agent frontmatter against opencode's agent shape, run the real guards on fake opencode events, and plan and apply installs in temp folders. `test/opencode-binary.test.mjs` runs the real binary (`B2A_OPENCODE_BIN`, PATH, or `~/.opencode/bin/opencode`; skipped when absent) with `debug agents --standalone`, an empty HOME and no provider: it checks the agents are listed, the plugin loads and no warning is logged. No test calls a model.
