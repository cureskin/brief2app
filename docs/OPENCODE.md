# brief2app on opencode

brief2app runs on opencode (2.x) as well as Claude Code. The deterministic core is the same; the opencode adapter (`lib/hosts/opencode/`, ADR-032) adds the pieces opencode reads: agents, skills, slash commands and one plugin that runs the guards. Since ADR-037 opencode installs and updates all of it through its own plugin manager. Claude Code is unchanged: its manifest, marketplace, hooks, skills and agents are not touched, and nothing here is loaded unless you add the plugin to opencode, run the fallback install command below or set `B2A_RUNTIME=opencode`.

Needs Node 22.8+ and opencode 2.x. The opencode 1.x plugin API (`@opencode-ai/plugin`) is not supported.

## Install

### With opencode's plugin manager (recommended)

```sh
opencode plugin add github:flashsprintsolutions/brief2app#main
```

opencode clones the repository with your own git credentials (a private fork works the same through `git+ssh://git@github.com/<owner>/brief2app.git#main`), installs its dependencies, adds the entry to your global config (`~/.config/opencode/opencode.jsonc`) and loads it at the next start. Start opencode in your app folder and check what it sees:

```sh
cd <your-app-dir> && opencode debug agents --standalone
```

`--standalone` keeps it from starting a background service. The list shows the 27 brief2app agents, each `mode: subagent`; the slash commands (`/brief2app-build` and the others) are registered by the same plugin.

To pass options, or to set it up for one project only, write the entry yourself, in the global `~/.config/opencode/opencode.jsonc` or in the project's `opencode.jsonc` (the object form is opencode's `{ "package", "options" }`):

```jsonc
{
  "plugins": [
    {
      "package": "github:flashsprintsolutions/brief2app#main",
      "options": {
        "orgConfig": "github:acme/standards/org-config.yaml@main",
        "selfImprove": "on"
      }
    }
  ]
}
```

| Option | Same as in Claude Code | What |
|---|---|---|
| `orgConfig` (also accepted as `orgConfigPath`) | `orgConfigPath` | The org config: a path, an https URL or `github:owner/repo/path@ref`. It is also written into the skills, as `--user-org-config`. Without it the plugin uses the org config remembered for the workspace from an earlier `--org-config` on `/brief2app-onboard` or `/brief2app-build` (so the option is not needed for that), else the project's `.brief2app/org-config.yaml`; `BRIEF2APP_ORG_CONFIG` in the environment wins over the option, as in Claude Code. `brief2app setup status` shows which one is in effect |
| `selfImprove` | `selfImprove` | `off`, `local` or `on` (default `on`) |

A value that cannot be used (a quote or a line break in `orgConfig`, a `selfImprove` that is not one of the three) and any other key is reported on stderr once at start and ignored: a bad option never stops the plugin.

What the plugin does at start (`opencode/server.js`, `lib/hosts/opencode/package.mjs`), with nothing copied into your project:

| Registered with opencode | From |
|---|---|
| every agent of the catalog (the plugin's, the org's `extensions.agentProfiles`, the project's) as `mode: subagent`, with the same `permissions` and model the file install exports | `ctx.agent.transform`, through `lib/hosts/opencode/profile.mjs` |
| the skills, with Claude Code's substitutions resolved from the plugin's own folder and data dir | `ctx.skill.transform`; the rendered folders (a skill's reference files are read from disk) are a cache in `<opencode data dir>/brief2app/skills`, rewritten when they change |
| `/brief2app-build`, `/brief2app-approve`, `/brief2app-status`, `/brief2app-discover`, `/brief2app-config`, `/brief2app-retro`, `/brief2app-onboard` | `ctx.command.transform`: each loads its skill with the arguments |
| the guards and checks (see [What the plugin does](#what-the-plugin-does)) | the same code as the file install's plugin |

The agents a run generates (`<repo>-developer`, `compliance-<domain>`) stay files, written to both CLIs' folders ([ADR-036](DECISIONS.md)); opencode reads them itself, so the plugin never registers them twice. An agent, skill or command that already exists, such as a file you wrote or edited, is never registered a second time: yours wins. The org's models (`agents.models`, `agents.tiers`) and profile extension are read at start from the caches (and, when an org config is set and not cached yet, from the network once, for at most 8 seconds), so they apply from the next start on when the first one could not fetch them. The user's own `~/.brief2app/agents` profiles are not registered (the file install does that only with `--global`).

### Update

opencode updates a package that names what it follows (`#main`, `@latest`, a version range, `#semver:`): at startup and every 24 hours it checks for a newer version, installs it and reloads the plugin; if the new version fails to load, the previous one keeps running. On demand:

```sh
opencode plugin check                 # which package plugins have an update
opencode plugin update brief2app      # update this one now (no name: every outdated one)
opencode plugin list                  # what is installed
```

Run from a project, the plugin's start brings that project up to date too: the setup migrations ([AGENT-REFRESH.md](AGENT-REFRESH.md#after-a-plugin-update)), the refresh of generated agents, and the runtime mirror. Nothing needs a re-run of an install command.

The version that runs: `opencode plugin list`, or `brief2app agents status` and `brief2app setup status` (`package.version`, `package.root`, and `package.active: true` when the process is the package plugin).

### Which version to follow

release-please tags releases `brief2app--v<version>` (two dashes, for example `brief2app--v0.38.0`), and bumps `.claude-plugin/plugin.json`, `package.json` and the lock file together, so the Claude Code plugin and the opencode package always carry one version.

| Spec | Follows | Notes |
|---|---|---|
| `github:flashsprintsolutions/brief2app#main` | every merge to `main` | **Recommended**: opencode documents a branch as a followed target. `main` holds only reviewed, CI-green changes, and the plugin's own migrations handle a layout change |
| `github:flashsprintsolutions/brief2app#semver:>=0.38.0` | releases only | npm's git resolver reads `v?<x.y.z>` from the end of a tag, so `brief2app--v0.38.0` is version 0.38.0 (checked against npm's `@npmcli/git`; not checked inside opencode). Use `>=`: on a 0.x version a caret range such as `^0.38.0` stays in 0.38.x |
| `github:flashsprintsolutions/brief2app#brief2app--v0.38.0` | nothing: a pinned release | `opencode plugin check` still reports newer ones, `plugin update` installs them |
| a full commit hash | nothing: pinned | |

Claude Code's marketplace update moves only when `plugin.json` changes version, that is, per release; `#main` moves per merge. Choose a `#semver:` range or a tag when you want releases only.

### Moving from the file-copy install

A project or user that ran `brief2app opencode install` has copies of the agents, skills and commands, and a pointer plugin. With the package plugin they would be registered twice, so:

- **The project's copies are removed by setup migration 003** the first time the package plugin starts in that project: only the files the install manifest (`.opencode/brief2app-install.json`) says nobody edited, after the usual backup in `.brief2app/backups/<ts>/` (`brief2app setup rollback <ts>` puts them back). A file you edited stays, with a `WARN setup:` line, and the package plugin leaves that agent, skill or command to the file; the unedited files of a skill folder with an edited file stay too, because the edited `SKILL.md` still reads them. Only paths inside the install's own folders (`agents`, `commands`, `plugins`, `skills`) are ever touched, whatever the manifest lists, and the manifest keeps the record of every file that stays. Restart opencode once: in the session where the copies were removed, the old pointer plugin is still loaded, so the package plugin registers nothing until then.
- **A 0.38 install next to the package plugin needs no manual step.** The pointer plugin of a 0.38 install re-exports a file that declares the plugin id `brief2app`, and that file stays on disk. opencode loads local plugin files before packages and refuses a second plugin with the same id (`Duplicate plugin ID: brief2app`, shown by `opencode plugin check` and `update`), so a package plugin that also had the id `brief2app` never started and its migration never ran. The package plugin now has its own id, `brief2app.package`, so both load: update the package once (`opencode plugin update brief2app`, or any restart that picks up the new version) and its first start removes the copies as above. Until the installed package is a version with the new id, `brief2app setup status` lists the install under `opencodeInstalls` with `clash: true` and the command that fixes it by hand, `brief2app opencode uninstall --project <dir>`. Run that command if `opencode plugin update` itself fails with the duplicate id error.
- **If both are still present** (an edited pointer plugin, or a user-wide install in `~/.config/opencode`) the package plugin registers nothing and says so once on stderr, instead of registering duplicates. Remove the copies with `brief2app opencode uninstall --project <dir>` or `brief2app opencode uninstall --global` (unedited files only; `--dry-run` first), or delete them by hand.
- The migration runs only where the package plugin runs. A project that is used only through the fallback install is left alone, and one that gets the package plugin later is migrated then. With `setup.autoMigrate: false` run `B2A_OPENCODE_PACKAGE=1 brief2app setup migrate` yourself.
- While the package plugin runs, `agents refresh` does not rewrite the copied install's files (it would put back what the migration removed).

### Fallback: the file-copy install

When the plugin manager is not an option (an offline machine, a folder you want to pin through files), `brief2app opencode install` still works as before. Get the plugin folder (a checkout of this repository, or the folder Claude Code installed it into), then, from anywhere:

```sh
node <plugin>/bin/brief2app.mjs opencode install --project <your-app-dir>
```

Restart opencode in `<your-app-dir>`. Check what it sees with `opencode debug agents --standalone`.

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

Run it again after you update the plugin, after you change `agents.models` or `agents.tiers`, and after you add a profile. `brief2app opencode uninstall [--project <dir> | --global] [--dry-run]` removes what it wrote that nobody edited (the migration to the package plugin above uses the same rule).

**Without the install manifest** (`.opencode/brief2app-install.json` deleted or lost) nothing says which agents, skills and commands the install copied, so the uninstall touches none of them. It judges only the pointer plugin (`plugins/brief2app.js`) by its content: when it is exactly the file the install generates (the `// generated by brief2app opencode install: edits are overwritten` header and the one `export { default } from "file://.../opencode/plugin.mjs";` line, nothing else) it is removed, because nobody can have edited it. A pointer that differs in any way stays and the result lists it under `kept`: delete `<project>/.opencode/plugins/brief2app.js` (or `~/.config/opencode/plugins/brief2app.js` for `--global`) by hand, then restart opencode. Delete the copied `agents/<role>.md` files, `skills/brief2app-*` and `commands/brief2app-*` by hand if you no longer want them. `brief2app setup status` lists such an install under `opencodeInstalls` with `manifest: false`, and either `fix` (the uninstall command, given only when it would remove the pointer) or `manual` (the file to delete).

## Use

The same flow as Claude Code, with opencode's command names:

| Claude Code | opencode |
|---|---|
| `/brief2app:build brief.md` | `/brief2app-build brief.md` |
| `/brief2app:approve <run-id> G2` | `/brief2app-approve <run-id> G2` |
| `/brief2app:status` | `/brief2app-status` |
| `/brief2app:discover`, `:config`, `:retro`, `:onboard` | `/brief2app-discover`, `/brief2app-config`, `/brief2app-retro`, `/brief2app-onboard` |

The CLI works from any terminal: `node <plugin>/bin/brief2app-opencode.mjs help` (the entry that pins the opencode host; the skills rendered for opencode call it, so no skill text carries `B2A_RUNTIME`).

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

The package plugin (`opencode/server.js`) and the file install's pointer (`plugins/brief2app.js`, which loads `opencode/plugin.mjs`) run the same guard code, and the second has its own plugin id (`brief2app.install`) so the two can be loaded together without a clash. Each sets `B2A_RUNTIME=opencode` for its process and, in `setup`, does what Claude Code's hooks do:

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
- **After a plugin update**, the generated profiles go stale, and with the fallback install so do its installed agents, skills and commands. The plugin's setup refreshes the ones nobody edited (`agents.autoRefresh`, default true); `brief2app agents status` and `agents refresh` do it on demand ([AGENT-REFRESH.md](AGENT-REFRESH.md)). The package plugin has nothing installed to go stale: its registrations are built at each start. An install made by an older plugin records its options on the next `opencode install`; until then `agents status` reports it as unchecked.
- **What opencode's docs do not settle** (checked with opencode 2.7.0 and a local plugin folder, not with `opencode plugin add`): whether a `private: true` package, as this one is (it is never published to npm), installs through `plugin add`; which package manager opencode runs for a git plugin (the plugin finds its dependencies beside its folder as npm leaves them, and installs them into its data dir otherwise); and whether `#semver:` accepts the `brief2app--v<x.y.z>` tags.
- **Companion plugins** (ponytail, superpowers; ADR-031): brief2app detects them from the `plugins` lists of opencode's config files (global, `OPENCODE_CONFIG`, the project's) and from the `.js` and `.ts` files and plugin folders in the global and the project's `.opencode/plugins` folders, reading only that list and matching the plugin's own name: an npm name or a `github:` or git repo name for a package, and for a local file or folder (a path entry, or a file in a `plugins` folder) the `name` in its nearest `package.json` (searched from its folder upwards, never into the `.opencode` folder or above it for a file in `plugins`), never its file name or text elsewhere in a path. A local entry that is named like a companion but has no package.json saying so (`/home/me/ponytail/index.js`, `.opencode/plugins/ponytail.js`) is unknown, not installed, so it never satisfies `require`: add `"name": "ponytail"` to its package.json (a plugin folder) or install the package with the command below; an entry starting with `-` disables a plugin, and one next to an enabling entry makes it unknown, and uses it for the `init-run` warning, `onboard preflight` and `companions.<name>: require`. Install them in opencode with `opencode plugin add @dietrichgebert/ponytail` and the `plugins` entry `superpowers@git+https://github.com/obra/superpowers.git` (opencode 2.0.4 or newer), then restart opencode ([ORG-SETUP.md](ORG-SETUP.md#11-companion-plugins-recommended-or-required)). A plugin that opencode loads some other way (a managed or remote config) is not seen: set the companion to `recommend` or `off` for such a setup.
- **A Claude Code terminal that starts opencode** shows both runtimes' variables: detection prefers Claude Code there. Set `B2A_RUNTIME=opencode`, or call `bin/brief2app-opencode.mjs`.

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
   node <plugin>/bin/brief2app-opencode.mjs init-run --brief brief.md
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

`node --test test/opencode-*.test.mjs test/runtime.test.mjs test/core-neutral.test.mjs test/setup-migrate.test.mjs`. The unit tests parse the exported agent frontmatter against opencode's agent shape, run the real guards on fake opencode events, plan and apply installs in temp folders, and run the package plugin's `setup` on a fake plugin context (registrations, options, the install it must not duplicate, migration 003) and check the package exports and the unchanged Claude Code manifests. `test/opencode-binary.test.mjs` runs the real binary (`B2A_OPENCODE_BIN`, PATH, or `~/.opencode/bin/opencode`; skipped when absent) with `debug agents --standalone`, an empty HOME and no provider: it checks the agents are listed, the plugin loads and no warning is logged. A second test loads this folder as a package plugin (a `plugins` entry with the folder's path, which is how opencode loads a local package) and compares every brief2app agent with the file install's, field by field. No test calls a model.
