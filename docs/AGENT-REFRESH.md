# Keeping generated agents and skills current after a plugin update

A run writes agent profiles into your project, and `brief2app opencode install` writes agents, skills and commands into `.opencode/`. They are built from the plugin (the base profiles, the generators, the skill texts), the org config and the run's data. When the plugin updates, they go stale: a new rule in the base `developer` profile never reached `releasebook-developer`, and an installed skill kept pointing at the old plugin folder. brief2app now records what each generated file came from, tells you when a source changed, and regenerates it (ADR-034). Nothing here calls a model or the network.

## What is generated, and from what

| Kind | Files | Generated from |
|---|---|---|
| `onboard-developer` | `<repo>-developer` written by `brief2app onboard agents` | the base `developer` profile, `lib/core/project/project-profile.mjs`, the repo map, the rules files, the onboarding's org config |
| `compliance-agent` | `compliance-<domain>` written by `brief2app compliance agents <run>` | the base `compliance-reviewer`, `lib/core/compliance/compliance.mjs` and `defaults/compliance`, the run's `compliance-scope.json`, `compliance-plan.json`, `compliance-profile.json` and effective config |
| `lane-developer` | `<repo>-developer` of the continuous flow, written by `brief2app agents write-developer` | the base `developer` profile, `lib/core/profiles/agent-lane.mjs`, the run's effective config, and the "Your repo" section, which is yours |
| `lane-migration-developer` | `<repo>-migration-developer`, written by `brief2app agents write-developer --kind migration` | the base `migration-developer` profile, `lib/core/profiles/agent-lane.mjs`, the run's effective config, and the "Your repo" section, which is yours |
| install files (opencode) | `.opencode/agents`, `skills`, `commands`, `plugins/brief2app.js` | the plugin's profiles and skills, the notes template, the plugin and data folders, the install options |

Files in a runtime's folder that brief2app did not generate (no provenance, no generated-by marker) are never listed or touched; a file the runtime mirror copied (kind `mirror`) belongs to `runtimes sync`, not to the refresh.

## Provenance

Each generated profile has one YAML comment line in its frontmatter:

```yaml
# brief2app-provenance: {"v":1,"kind":"onboard-developer","role":"api-developer","ref":{"project":"shop","repo":"api","profileDir":"..."},"sources":{"base":"...","generator":"...","inputs":"..."},"plugin":"0.37.0","content":"..."}
```

A comment is the one place both runtimes accept: opencode logs a warning for an unknown frontmatter key, and no runtime reads a comment. `plugin` is the version of the plugin that generated the file. Every later plugin update refreshes the profiles nobody edited (the session start does it, see below) and writes the new version into this line, with new hashes. A generated profile with no such line, no version, was written by a plugin older than this and counts as an update required (below). `sources` are 16-character hashes of the base profile, the generator code and its inputs; `ref` is what is needed to render the file again (the project and repo, or the run and domain). `content` is the hash of what was written, so a hand edit shows as a different hash. The opencode install keeps the same facts in its manifest (`.opencode/brief2app-install.json`: `pluginVersion`, `inputs` with the options baked into the skills, and per file `provenance` with the plugin version and source hashes), since its files are tracked there already.

## `brief2app agents status [<run>] [--global]`

Lists every generated file, per runtime folder in use (the active runtime's first), as:

- `up-to-date`
- `stale`, with the source that changed: `the base profile changed`, `the generator changed`, `its inputs changed` (for the install: `the skill source changed`, `the notes template changed`, `the plugin folder, data dir or install options changed`, `the source profile changed`, `agents.models or agents.tiers changed`)
- `update-required`: no plugin version is recorded (no provenance line: written by a plugin older than ADR-034), so it is regenerated and stamped. A lane developer is recognised by its `x-brief2app` role and tier and the plugin's "Developer profile (brief2app)" section; a file with a generated-by marker (onboard, compliance) by that marker. `ambiguous` says the plugin's part cannot be located (see refresh)
- `hand-edited`: the file differs from what was generated (`stale: true` says the plugin also changed it)
- `orphaned`: its source is gone (the repo map, the compliance domain, the run, the skill the plugin no longer ships)
- `unchecked`: it cannot be told (an install made before options were recorded, a lane developer whose "Developer profile (brief2app)" heading was removed, a file written by a newer plugin, a profile from an older plugin with only a marker, an org profile extension that is remote and not cached)

It compares hashes first and renders a file again only when a hash differs, to tell a real change from a refactor of the generator that left the output as it was (that case is `up-to-date` and only the record is rewritten by the next refresh).

`<run>` adds that run's registry to the running agents the refresh defers for (the active run is always read). `--global` also checks opencode's own config folder.

## `brief2app agents refresh [<run>] [--dry-run] [--force] [--prune] [--global]`

Regenerates what is stale or update-required from the current plugin and the recorded inputs, in every runtime folder in use. Each folder gets its own runtime's format.

- **Idempotent**: a second run changes nothing.
- **A hand-edited file is never overwritten** without `--force`. When the plugin also changed it, the new version is written beside it as `<file>.new` (once; run again and it is left as it is) and reported under `newFiles`. Merge it by hand, or `--force` to overwrite.
- **A running agent is not touched**: if the run registry (`agents-running.json`) shows an agent with that role, the file is `deferred` and reported. Run the refresh again when it returns.
- **Orphans** are listed; `--prune` removes the ones nobody edited (`--force` also the edited ones).
- **`--dry-run`** reports without writing.
- A lane developer's "Your repo" section is yours: edit it any time, refresh keeps it and regenerates the rest (the frontmatter and the plugin's developer profile).
- **A profile with no plugin version (`update-required`) is adopted automatically, with no `--force`:** the plugin's part (the frontmatter and the "Developer profile (brief2app)" section) is regenerated from the current plugin, a lane developer's "Your repo" section is kept byte for byte, the provenance line is stamped with the plugin version and hashes, and the other CLI's copy is written too. The original is saved first under `.brief2app/backups/adopt-<ts>/` (`setup rollback adopt-<ts>` restores it). When the plugin's part cannot be located unambiguously (its heading is missing or appears twice, or a section was added after it by hand), nothing is replaced: the current version goes beside it as `<file>.new` and the digest warns. A profile that cannot be regenerated from the file alone (an onboard profile, a compliance profile whose run is gone) stays `update-required` with the command that regenerates it (`onboard agents <project>`, `compliance agents <run>`). A running agent's profile is deferred. The header is regenerated the way a fresh `agents write-developer` writes it, from the file's own name, description and "Your repo" section, so the description and the goals that name the lane's repo ("... with tests in acme/shop only") survive and only the plugin-owned keys (the tools, the other goals, the inputs, the escalation) come from the plugin. A goal that names a repo the "Your repo" section does not mention is kept too, with a WARN to check it.
- An opencode install made before options were recorded is `unchecked`: run `brief2app opencode install` once (the same options as before) and it is recorded.

## Automatically

At session start (the SessionStart dependency hook on Claude Code, after the dependency step; plugin setup on opencode), and at `init-run` and `resume`, brief2app first runs the pending setup migrations (below), then refreshes the files that are stale and not hand-edited and adopts the ones with no plugin version, then prints what changed. Hand-edited, orphaned and global files are only reported. The output tells you when an agent type may need `/agents` to reload.

Turn it off in the org config:

```yaml
agents:
  autoRefresh: false   # default true: only report stale files
```

The session start reads the config from the active run or from local files and caches, never the network. `watch-prs` and `pr-digest` run `agents status` and add a `WARN agents: ...` line (and a `warnings` entry in `pr-digest.json`) when something is stale, so a long run learns about it without a restart; refresh then runs when you call it, and defers the running roles.

## After a plugin update

A release that changes what brief2app puts on disk ships a migration (`migrations/NNN-<name>.mjs`, ADR-036). The project records the layout version it is on in `.brief2app/setup.json`; when the plugin has newer migrations, they run before any new task starts, then the agent refresh and the runtime mirror run on the migrated layout. Nothing calls a model or the network, and each migration is idempotent.

- **When:** every session start (Claude Code's SessionStart hook, opencode's plugin setup), `init-run`, and before `agents start`. By hand: `brief2app setup status`, `setup migrate [--dry-run]`, `setup rollback <backup>`.
- **Migration 003, `opencode-package-plugin`:** with opencode's package plugin running (`B2A_OPENCODE_PACKAGE=1`, which the plugin sets), the project's `brief2app opencode install` copies (agents, skills, commands, the pointer plugin) are removed, only the files the install manifest says nobody edited; an edited one stays with a WARN. It is `recheck`: checked at every start, never recorded as done while the package plugin is not in use, and it never lowers the recorded version. While the package plugin runs, `agents refresh` leaves the copied install alone. See [OPENCODE.md](OPENCODE.md#moving-from-the-file-copy-install).
- **Migration 002, `adopt-legacy-profiles`:** every generated profile with no plugin version is regenerated and stamped as `agents refresh` describes (the repo section kept byte for byte, the original in the migration's backup, `.new` plus a WARN when the plugin's part cannot be located); the digest says `setup: adopted N legacy profiles (plugin vX)`. `setup rollback` restores the originals; `agents refresh` then leaves them alone until `setup migrate` runs.
- **Migration 001, `shared-agent-layout`:** the generated profiles (`<repo>-developer`, `compliance-<domain>`) used to live only in the folder of the runtime that wrote them. It writes the missing copy for the other CLI (each in its own format, with the same provenance) and takes over the opencode install's copy of a generated profile.
- **Backup:** every file a migration touches is copied to `.brief2app/backups/<ts>/` with a `manifest.json` first (the folder is gitignored). `setup rollback <ts>` puts the files back and pauses automatic migration until you run `setup migrate`; a file you edited since stays, with the backed-up version beside it as `.new`.
- **Hand edits:** a file that is not what brief2app wrote is never overwritten: the new version goes beside it as `<file>.new` with a `WARN setup:` line (the digest shows it for a day).
- **Only generated setup files:** both CLIs' agent, command and skill folders, `.brief2app/agents`, the opencode install manifest and `setup.json`. Never run state, approvals, the ledger, secrets, other settings or application code; a migration that plans anything else fails.
- **Running agents:** migrations run only when no run lists an agent as running; otherwise they are deferred (`WARN setup: ... deferred`). Running agents finish on the layout they started on, and `init-run` and `agents start` wait for the migration, with the reason, until it has run. `resume` of a run in flight is never refused.
- **A failure** restores that migration's files from its backup, stops, records the error in `setup.json` and blocks new runs and agents with a message until `brief2app setup migrate` succeeds. The session start does not retry by itself.
- **Org config:** `setup.autoMigrate: false` only warns and blocks new tasks until you run `brief2app setup migrate`. `pr-digest` and `watch-prs` show `setup: migrated from vX to vY`, and anything pending, deferred, failed or skipped.
- **Writing one** (for a change to the on-disk layout): add `migrations/<next number>-<name>.mjs` exporting `{ id, name, description, check(ctx), plan(ctx), apply(ctx, plan) }`, all synchronous. `check` returns `{ needed, reasons }` and must be cheap; `plan` returns `{ steps: [{ op: 'write'|'remove', file, text?, guard, reason }] }`, where `guard` is the sha256 the file has when brief2app wrote it (null: must not exist); `apply` calls `ctx.applySteps(plan.steps)`. Test it on an old layout, on a hand-edited file and on a failure.

## Both CLIs

A generated profile is written to `.claude/agents` and `.opencode/agents` with the same provenance, so `status` lists both copies (the warnings count one profile once) and `refresh` regenerates each in its own format. A file you add by hand to one CLI's folder is mirrored by `brief2app runtimes sync` ([OPENCODE.md](OPENCODE.md#using-both-clis-in-one-project)); mirrored copies have a provenance line of kind `mirror` and are not listed here.

## Lessons are not part of a profile

What developer agents learn from reviews lives in `.brief2app/lessons/<role>.json` (ADR-035, [LESSONS.md](LESSONS.md)), read by the agent at its start with `brief2app lessons show <role>`. No generated profile contains it, so a lesson never makes a profile stale or hand-edited, and `agents refresh` can neither drop nor change one.

## Limits

- `brief2app onboard agents` and `brief2app compliance agents` still rewrite their files when you run them, as before; `agents refresh` is the conservative path.
- The refresh renders the compliance agents from the scope on disk (`compliance-scope.json`). A plugin change that alters which controls apply needs `brief2app compliance agents <run>`, which re-evaluates the scope.
- A lane developer's frontmatter is regenerated from the base profile (the name, description and role, and the goals that name the lane's repo, are its own). A profile whose frontmatter was customized shows as `hand-edited`.
- A running Claude Code session loads agent types at start: a refreshed profile applies to agents started afterwards (`/agents` reloads the list).
- opencode agents exported from a remote org profile extension (`extensions.agentProfiles` as a `github:` ref) are checked with `agents refresh`, which fetches it, and are `unchecked` in `status`, which does not use the network.
