# Org setup

## 1. Write the org config

Start from [templates/org-config.example.yaml](../templates/org-config.example.yaml) and keep it in a repo you control, for example `acme/eng-standards/brief2app/org.yaml`.

Rules for the file:

- **`locked`** lists keys a project or brief cannot override. If a brief or project config conflicts with a locked key, the conflict is shown at G1 instead of being applied silently.
- **Merging:** objects deep-merge and arrays replace.
- **`extends`** takes another ref, or a list of refs, up to 3 levels deep. Bases merge in list order (later ones win), then the file itself. Cycles are rejected. Inside a `github:` or `https://` config, a relative path such as `stacks/nodejs.yaml` resolves to the same repo and ref (or the same URL base). A list lets one org config pull in a file per language or framework:
  ```yaml
  # github:acme/eng-standards/brief2app/org-config.yaml: general rules every application follows
  extends: [stacks/nodejs.yaml, stacks/react.yaml, stacks/python.yaml]   # how each stack does it
  ```
- **No secrets.** Values that look like secrets are rejected. Name the secret manager instead (`cloud.secrets`).
- **Validate:** a local file: `/brief2app:config validate <path>` (schema check of that one file). A remote ref (`github:`/`https://`): `/brief2app:config validate --org-config <ref>`, which fetches it, follows `extends` and validates the merged result. `/brief2app:config show` prints the effective config, with the layer each key came from.

## 2. Point installs at it

The first source found wins:

| Source | Use for |
|---|---|
| `--org-config <ref>` on `/brief2app:build` or `/brief2app:onboard` | that command, and it is remembered for the workspace (below) |
| `BRIEF2APP_ORG_CONFIG` env var | CI / shells |
| plugin option `orgConfigPath` (asked at install, `/plugin` → configure) | each developer |
| the org config remembered for this workspace | later commands in either CLI, with no flag |
| `.brief2app/org-config.yaml` in the project | per project |
| managed: `<managed dir>/brief2app/org-config.yaml` | IT-managed machines |

**Remembered org config.** An org config given with `--org-config` on `init-run` or `onboard init`, once it has loaded, is recorded in the workspace's own state file `.brief2app/org-config-source.json` (a local path as an absolute path; `init-run` and `onboard init` add this file to `.gitignore`, so the local path is not committed). Every later command in Claude Code and in opencode then uses it without the flag, so there is no need to also set the plugin option in `~/.config/opencode/opencode.jsonc` or in Claude Code's settings; brief2app writes into neither. The flag, `BRIEF2APP_ORG_CONFIG` and the plugin option still win over it, locked keys apply as for any org config, and a remembered local file that no longer exists is skipped with a warning. `brief2app setup status` (key `orgConfig`) and `brief2app setup org-config` show which org config is in effect, its layer (`flag`, `env`, `userConfig`, `remembered`, `project-file`, `managed`) and the remembered one; `brief2app setup org-config --forget` clears it. Read-only commands (`config show`, `onboard preflight`) never remember.

The managed directory is:

| OS | Path |
|---|---|
| macOS | `/Library/Application Support/ClaudeCode` |
| Linux | `/etc/claude-code` |
| Windows | `C:\Program Files\ClaudeCode` |

A ref can be any of these:

- a local path;
- an `https://…` URL;
- `github:owner/repo/path@ref`, fetched with the user's `gh` or `git` credentials so private repos work.

Append `#sha256=<hex>` to pin the exact content.

Remote configs are cached in `~/.brief2app/cache/config` with ETag revalidation. `cache.ttlMinutes` defaults to 60. If the network fails, the last good copy is used and the run says so.

## 3. Fail closed (optional)

To fail closed, set `requireOrgConfig: true` in the managed file, or `BRIEF2APP_REQUIRE_ORG_CONFIG=1`. A run then refuses to start if the org config cannot be loaded. Once a remote config has asked for this, the requirement is cached, so taking the network offline does not bypass it.

## 4. Org agent profiles (optional)

Profiles are looked up in this order. The first match by name wins.

1. managed `<managed dir>/.claude/agents`
2. org extension: `extensions.agentProfiles: github:acme/eng-standards/brief2app/agents@v3`
3. project `.claude/agents`
4. user `~/.claude/agents`
5. built-in

The `.claude/agents` folders are Claude Code's. Under another agent terminal the same lookup uses `.brief2app/agents` first (see [ADAPTERS.md](ADAPTERS.md)).

Profiles must keep the `x-brief2app` block (role, tier, inputs, outputs). Check them with `node bin/brief2app.mjs profiles validate`.

## 5. Budgets

By default a run has **no spend cap**: brief2app aims for a production-grade build with full research, so the ledger tracks and reports cost (`/brief2app:status`) but never stops the run. Agents have no turn caps, and discovery keeps every gap.

To opt in to limits, set `budgets.perRunUsdMax` and/or `perPhaseUsdMax` (and `discovery.maxItems` to cap the gap list):

- At 80% of a budget, the run warns.
- At 100%, the run moves to `blocked: budget` and new subagents are denied.
- `/brief2app:approve` or `brief2app budget raise <run> --run-usd N` raises the limit, and the raise is logged as a BUDGET approval.
- A limit the human gives in chat during a run is recorded the same way (`brief2app budget raise <run> --run-usd N [--phase-usd N]`), so it applies only to that run.

The `budget` block in each agent profile (`maxTokens`, `maxUsd`) is a forecast hint, not a cap; nothing stops an agent when it is exceeded.

Developer concurrency follows the machine load by default (`budgets.parallelism.mode: adaptive`): the orchestrator runs `brief2app parallelism <run> --running N` before starting developers. It starts more while CPU is below `scaleUpBelowCpuPct` (75) and free memory stays above `minFreeMemoryMb` (1536). Above `scaleDownAboveCpuPct` (90) it stops refilling slots, and after `sustainedHighMinutes` (5) it stops the newest developer, never going below `minDevelopers` (1). `maxDevelopers` (16) is the ceiling. `mode: fixed` uses `maxParallelDevelopers` (default 4) instead. Neither limits spend. When a slot frees, open-PR work takes it first (conflict resolution, review and Sonar fix rounds, default-branch merges into an open PR), one developer per PR in parallel, also for a PR whose merge-order dependency is still open (its conflicts are resolved now, the rest is a later round). This is pick order, not a reason to idle: every slot left goes to new tasks at once, and with free capacity and nothing briefed the orchestrator asks the technical-program-manager for work. With limited slots the order is first PRs whose merge-order dependency just merged (they can merge next), then approved PRs with conflicts or findings, then the other PR rounds (approved before unapproved), then new tasks in the TPM's rank order. The command also reports `disk` (free percent and GB of the project's filesystem) and adds a `warnings` entry below 15% free: remove the worktrees of merged or closed PRs (`git worktree remove`, never `--force`, keeping any worktree another worktree's `node_modules` links into) before starting more developers.

Each developer's dev and e2e servers get ports reserved for its task: the orchestrator runs `brief2app port <run> <task-id> [--avoid <project default ports>]` before launching it and passes the port in the prompt. A task that runs several servers gets one port per server with `--name` (`brief2app port <run> <task-id> --name api --name ui --name e2e` returns `{ taskId, ports: { api, ui, e2e } }`, each stable on a re-run and stored as `<task-id>#<label>`). Reservations live in the run's `artifacts/ports.json` (4300-5299 by default, starting from a hash of the task id, skipping ports in use) and are released with `--release` (every label of the task at once) when the task's PR merges or closes, so two parallel developers never test against each other's server. Reserve and release only through the CLI; do not edit `ports.json` by hand. The CLI still reads a flat file (`{ "<task-id>": <port> }`) that an older run kept by hand, and rewrites it in its own format on the next reservation, keeping every entry.

In the continuous delivery flow the orchestrator waits for PR news with `brief2app watch-prs <run> [--interval-sec 120] [--max-minutes 360]`, run as one background command. It is the plugin's own read-only poller, not an agent: every interval it reads each PR in `artifacts/pr-tracker.json` that is open with one GraphQL query (an entry the tracker already records as merged or closed but not yet reported is listed from the tracker, with no query) (a query, never a mutation; GitHub only), keeps a sha256 state hash and the digest entry per PR in `artifacts/pr-watch-state.json`, writes `artifacts/pr-digest.json`, and exits 0 with `{changed: [{pr, verdict, reasons}], digest, nextMerge}` only when a PR gains a `MERGE`, `ROUTE`, `RERUN`, `CLOSED` or `MERGED` line (or keeps one with a new head or reason), the same with `reason: "actionable-at-start"` when a PR already has such a line at its first poll (before any sleep; pending CI alone does not count), 0 with `{changed: [], stalled: [...]}` when `agents-health` flags a subagent it had not reported (`--no-agents-health` turns this off), 0 with `{changed: [], idle: true}` when nothing open is tracked, or 8 with `{timeout: true}`. A move into `WAIT`, running checks, or a new head that `pr-tracker.json` already records as the PR's `headSha` never wake it; edits to the tracker itself never do. `brief2app pr-digest <run> [--json]` does one poll and prints the digest. Neither writes to GitHub or the tracker, so no model tokens are spent while nothing changes. Configure both with `cicd.prWatch`: `ignoredChecks` (default `[claude-review]`; only their status is ignored), `sonar.checkName` and `sonar.botLogins` (Sonar is read only from that GitHub check run and the bot's PR comment, never from the Sonar API; an empty `checkName` turns Sonar off), `reviewBots` (`[{login, summaryMarker}]`), `selfLogin`, `skipLabels` (default `[claude-pr-steward-watching]`: WAIT "external fixer"), `intervalSec` and `minRateRemaining`.

`brief2app agents-health <run>` reads the session's subagent transcripts (`~/.claude/projects/<project>/<session>/subagents/*.jsonl`, session from the run lock) and prints only flagged agents: no tool call for `--stale-minutes` (30), polling-loop commands, background shells open that long, or a return while a shell runs. It is plain code with no model tokens.

`merge.requireApprovalOnHead` (default `false`) sets what counts as approval when the orchestrator merges in the continuous flow: `false` accepts GitHub's `reviewDecision: APPROVED`, so an approval given before later fix commits still counts; `true` requires a human approval of the PR's head commit.

Application-specific checks are not plugin commands. At build start the orchestrator writes the run's own no-LLM scripts under `.brief2app/runs/<run>/scripts/` from this config and the plan: application-specific extras to the plugin's PR digest (for example a dependency on a client release), the merge-order file, a capacity check, worktree and disk cleanup, a conflict pre-check, fix-round templates and a hand-off recorder. Put your checks to ignore, Sonar check name and review bots in `cicd.prWatch`, and other CI details in the `cicd` block. The contract and the script kinds are in `skills/build/reference/deterministic-scripts.md`.

### Cost tracking, telemetry and model tiers (ADR-026)

Cost is reporting only. The ledger (`ledger.jsonl`) is the one place a budget is checked; telemetry never pauses or limits a run.

**Cost report.** `brief2app cost report <run>` writes `artifacts/cost-report.json` (`schemas/cost-report.schema.json`): USD and tokens by role, phase, task and model, the cache-read share, cost per merged PR (from `pr-tracker.json`), watcher wakes (exits of `watch-prs`, counted in `pr-watch-state.json`) and agent runs per role (from `agents-log.jsonl`, the history the registry appends on every `agents start` and `agents stop`). Spend of in-process subagents is joined to its task through the agent id in the ledger and the registry. It works under every runtime. `budget record` takes `--task`, `--agent-id`, `--cache-read`, `--cache-write` and `--usd` for usage that a headless launcher reads from an agent's own report.

**Cost sources.** `telemetry.source` (default `auto`) picks where usage comes from: under Claude Code, subagent transcripts (`claude-transcript`, what the budget hook records) plus OTel export (`claude-otel`) when an endpoint is set; elsewhere only the ledger (`ledger-only`). `ledger-only` under Claude Code stops the hook from recording transcripts, so only `budget record` adds spend.

**OpenTelemetry export (Claude Code only, off by default).** Set your collector in the org config; the plugin ships no endpoint:

```yaml
telemetry:
  otlp:
    endpoint: https://otlp.example.com     # your OTLP collector, no credentials in the URL
    protocol: http/protobuf                # or grpc, http/json
    headersEnv: ACME_OTLP_HEADERS          # NAME of the env var that holds the headers, never the value
  resourceAttributes: { team: platform }   # static, low-cardinality org dimensions (b2a.* is reserved)
  logToolDetails: false                    # true exports tool parameters and real agent names; review before enabling
  exporters: { metrics: true, logs: true, traces: false }
```

`brief2app telemetry env <run> [--phase P] [--task T] [--role R] [--shell]` prints the env for the active runtime: `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER` and `OTEL_LOGS_EXPORTER=otlp`, the endpoint and protocol, and `OTEL_RESOURCE_ATTRIBUTES=<static>,b2a.run=<id>,b2a.phase=<P>,b2a.task=<T>,b2a.role=<R>` (only the tags given). The headers value is never printed: `--shell` writes `export OTEL_EXPORTER_OTLP_HEADERS="$ACME_OTLP_HEADERS"`, so your shell copies it at launch, and the JSON form leaves it out. With no endpoint it prints `{}`; under a runtime without OTel it prints `{}` and says `unsupported`. Traces also set Claude Code's beta switch (`CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`).

Resource attributes are fixed per process:

- **The orchestrator session** gets `b2a.run`: resume a run in a shell started with `eval "$(brief2app telemetry env <run> --shell)"`, or let a headless launcher set it. A brand-new run has no id until `init-run`, so its first session carries only your static attributes.
- **Headless lanes** (`claude -p` per task) get `b2a.phase`, `b2a.task` and `b2a.role` from `telemetry env --phase --task --role --shell`; `brief2app models <run> --role R --phase P` gives their `--model` and, when a limit is set, `--max-budget-usd` with the spend left.
- **In-process subagents** share the session's attributes. Claude Code's OTel events (`claude_code.api_request` and the other events of a subagent) carry `agent_id`; metrics do not. Metrics carry `agent.name`, which for plugin subagents reads `custom` unless `logToolDetails: true`.

Backend query shape (names as your backend maps them; many turn `.` into `_`):

- Spend per task and role for headless lanes, from the cost metric: `sum by (b2a_task, b2a_role, model) (increase(claude_code_cost_usage{b2a_run="<run>"}[<range>]))` (a Prometheus-style backend may add a unit or `_total` suffix to the name), and tokens likewise from `claude_code_token_usage` by `type` (`input`, `output`, `cacheRead`, `cacheCreation`).
- Spend of in-process subagents, from the events: filter `event.name = "api_request"` and `b2a.run = "<run>"`, then `sum(cost_usd)` grouped by `agent_id` and `model`. Map `agent_id` to the task with the run's `artifacts/agents-log.jsonl` (`agentId` to `taskId`, `role`, `phase`), either by loading it as a lookup table in your backend or by reading `cost-report.json`, which already joins the ledger the same way.
- The plugin never queries the backend; it only exports.

**Model tiers.** Each agent profile names `x-brief2app.modelTier`: `planning` (architect, tech-lead, technical-program-manager, product-manager, impact-analyst, system-mapper, compliance-officer), `build` (developers, integrator, qa, devops-release, designer-ux, observability, repo-reader, researcher, skeptic, retro, the client personas), `review` (code-reviewer, security-reviewer, ux-reviewer, compliance-reviewer) or `status` (delivery-manager, pr-steward). `agents.tiers` maps tiers to models (built-in `{ planning: opus, build: sonnet, review: opus, status: haiku }`); the reviewers stay on Opus by human decision. `agents.models.<role>` still wins for one role. If Haiku misses delivery findings, set `agents.tiers.status: sonnet`. `brief2app models <run>` prints the model and its source per role; the orchestrator passes it when it starts each agent. Your own profiles may name a `modelTier` too; without one, their `model` applies.

## 6. Auto-update and pinning

Third-party marketplaces do not auto-update by default. Either turn auto-update on for the `brief2app` marketplace, or pin a release tag (`brief2app--v<x.y.z>`) using a marketplace source pinned to that git ref. See the Claude Code marketplace docs for the ref syntax your version supports.

### Generated agents after an update

The plugin writes agents into your projects (`<repo>-developer`, `compliance-<domain>`) and, on opencode, agents, skills and commands into `.opencode/`. After a plugin update, `brief2app agents status` lists those that are stale, hand-edited or orphaned, and `brief2app agents refresh` regenerates the stale ones (a `.new` beside a hand-edited file, nothing under a running agent). It runs by itself at session start, `init-run` and `resume`; set `agents.autoRefresh: false` to only report. Details: [AGENT-REFRESH.md](AGENT-REFRESH.md).

### Setup migrations after an update

A plugin release that changes what brief2app writes into a project ships an ordered migration. The project records its layout version in `.brief2app/setup.json`; at session start, `init-run` and before an agent starts, pending migrations run first (backup under `.brief2app/backups/`, never overwriting a hand edit, deferred while an agent runs, restored and blocking new tasks on failure), then the agent refresh. Set `setup.autoMigrate: false` to only warn and block new tasks until `brief2app setup migrate` runs. `brief2app setup status|migrate [--dry-run]|rollback <backup>`. Details: [AGENT-REFRESH.md](AGENT-REFRESH.md#after-a-plugin-update).

### Claude Code and opencode in one folder

A project can be used from both CLIs: generated agents are written for both, and agents, commands and skills added by hand to one are mirrored to the other (`brief2app runtimes sync`, automatic at session start). Keep project instructions in `AGENTS.md` with a `CLAUDE.md` that starts with `@AGENTS.md`. See [OPENCODE.md](OPENCODE.md#using-both-clis-in-one-project).

## 7. Existing projects (optional)

To run brief2app on an existing multi-repo project, list it under `projects` and onboard it once with `/brief2app:onboard <name>` (see [EXISTING-PROJECTS.md](EXISTING-PROJECTS.md)):

```yaml
projects:
  shop:
    repos: [shop-api, shop-web]          # folders cloned side by side in the workspace; one missing from the profile makes it stale
    approvers: [lead@acme.example]       # who may approve the profile at G0 (git user.email); empty: anyone
    profileDir: acme-knowledge/projects/shop   # local clone of the org knowledge repo; default .brief2app/projects/shop
    links:                               # how the repos link: written by onboarding as a proposal after G0, built by script, never by hand
      - { from: shop-web, to: shop-api, kind: generated-client, via: "getOrder, listOrders" }
```

`links` is a list of `{from, to, kind, via}`: `kind` is `calls-http`, `generated-client`, `shared-store`, `queue`, `deploys` or `ci-workflow`, and `via` is short evidence (an operationId, a collection, a queue, a workflow file). `/brief2app:onboard <name> --all` onboards every git repo of the workspace, and `--add <repo>` / `--add-new` add repos one at a time later; each approved round proposes the new `repos` and `links` for this file. A local org file is updated in place only after G0 is approved and only while it is still the file the proposal was made against; for a `github:` org config brief2app writes `org-config.proposal.yaml` in `.brief2app/onboarding/<name>/` and tells you to merge it through a pull request (brief2app never pushes). Both Claude Code and opencode can start, resume and add to an onboarding: its state is in the workspace's `.brief2app/`.

The org config still wins for policy (security, compliance, PR and review rules, secrets, release gates, locked keys) and for new code with no local convention; the project's recorded conventions win for structure and style. The org's compliance frameworks apply to existing projects by default.

## 8. Self-improvement

`selfImprove.mode` controls where retro proposals go:

- `on` (default): after every run, retro proposals are applied after G5 review:
  - **generic** proposals (better prompts, checklists, fixes) become a PR to the plugin;
  - **org** proposals (your stack, conventions, settings) update your org config where it lives: a local file (`--org-config ./org.yaml`, `.brief2app/org-config.yaml`, the plugin option or `BRIEF2APP_ORG_CONFIG`) is updated in place, and a `github:owner/repo/path@ref` org config gets a PR to that repo.
- `local`: proposals are saved to `~/.brief2app/retros` only.
- `off`: no proposals.

**Measured proposals (ADR-028).** Before the retro agent runs, `brief2app retro inputs <run>` collects the run's metrics from `cost-report.json` and `engine-report.json` (plus the same metrics from your org's last 10 retros, keyed by the org config's `org` name). Each proposal cites the metrics it targets and the expected change; `brief2app retro check <run>` refuses a value that differs from the measured one. A generic proposal with nothing to measure is shown at G5 as `unmeasured`. For each code-graph engine the retro lists items added, confirmed and contradicted, time, cost and the trend; an engine that only contradicted the scripts gets a plugin proposal (fix its adapter or bump its pin). The retro never proposes turning an engine off: `engines.*: off` is your explicit opt-out. A missing engine report is flagged as an error.

`selfImprove.target` sends plugin PRs to an internal fork instead of upstream. Every proposal is scanned for secrets, which block it, and for org-specific terms, which are highlighted. An org config that is managed by admins, served from an https URL, or pinned with `#sha256=` is never changed by brief2app: its proposals are saved locally. Org proposals never remove `locked` keys or loosen `security` or `licensing`, and G5 calls out any change to those sections.

## 9. Compliance: SCF lookups and overlay (optional)

With `compliance.frameworks` set, brief2app looks up Secure Controls Framework (SCF) controls for the applying frameworks: `compliance-scope.json` lists, per applicable control, the SCF ids that SCF itself maps to the control's clauses, and the domain agents cite them. The SCF catalogue is used unmodified and attributed under CC BY-ND 4.0 ([compliance/SCF.md](compliance/SCF.md)). The build's compliance step downloads the pinned release once into the plugin data dir with `brief2app compliance scf fetch`, which checks its SHA-256. `compliance.scf.release: off` turns the lookup off; everything else in compliance works without it.

Tailor it with an overlay in your own repo, never in the plugin. The overlay is a filter and notes keyed by SCF id (`compliance-overlay.schema.json`); it cannot change catalogue text:

```yaml
# github:acme/eng-standards/compliance/scf-overlay.yaml
version: 1
select: [IAC-06, CRY-05, MON-03, PRI-14]   # optional: only these SCF ids stay in scope
exclude:
  - { id: MON-03, reason: "Central SIEM monitoring is run by the group security team, not per app." }
notes:
  IAC-06: "Roles come from the org SSO groups; evidence in the access-review sheet."
```

```yaml
# org config
compliance:
  frameworks: [ISO27001, DPDP]
  overlay: github:acme/eng-standards/compliance/scf-overlay.yaml@main   # local path, https:// or github:, optionally #sha256=<hex>
```

`compliance check`, `scope` and `agents` read the overlay into the run (`artifacts/compliance-overlay.json`), so the gates use the same copy without fetching. An excluded id stays visible in the scope with your reason. `brief2app compliance scf lookup <framework|control|SCF id> --run <run-id>` shows the SCF ids with the overlay applied.

Which frameworks apply to an app is decided by the rules table `defaults/compliance/applicability.yaml` from the app's facts; the compliance officer only fills the facts and decides frameworks the table leaves `undetermined` (an org fact only the human knows), and the human confirms those and any override at G1.

## 10. Code-graph engines (required, installed by brief2app)

Two code-graph engines add to what the onboarding and impact scripts find (ADR-029). Both are free and MIT-licensed. They are required, and brief2app installs and updates them itself at the versions it pins (ADR-030): there is nothing for you to install. An org that does not want one turns it off explicitly (below).

| Engine | Pinned | Source and check | Adds | Config key |
| --- | --- | --- | --- | --- |
| [codebase-memory-mcp](https://github.com/DeusData/codebase-memory-mcp) | 0.13.0 | GitHub release archive for the platform (`-portable` on Linux), sha256 pinned | cross-repo HTTP links and route-to-handler edges to the system map (one combined index of all onboarded repos) | `engines.systemMap` |
| [codegraph](https://github.com/colbymchenry/codegraph) | 1.6.7 | npm package plus its platform bundle, `npm ci --ignore-scripts` from the committed lockfile (sha512 per package) | the impact set and affected tests of a diff (`impact analyze`), and the router flow map of UI repos (`system-index.json` `uiFlows`) | `engines.impact` |

**Install (automatic).** `onboard init` (the onboard skill's first step), `onboard system-index`, `impact analyze` with a diff, and `init-run --project` / `resume` of an existing-project run install the engines first. Each lands in the plugin data dir, `<data dir>/engines/<id>/<version>/` (the shared folder both Claude Code and opencode use: `B2A_SHARED_DIR`, else `B2A_DATA_DIR`, else `~/.brief2app`; a copy already installed under the other CLI's plugin data folder is adopted instead of downloaded again, ADR-038): never a global install, never `npx` at call time, never inside a repo. When the pinned version is already there this is a no-op. To install ahead of time, or check, run:

```bash
node bin/brief2app.mjs engines install [--engine <id>]   # install the pinned versions (no-op when present)
node bin/brief2app.mjs engines install --check           # installed or not, per engine; exit 1 when one the config uses is missing
node bin/brief2app.mjs engines status [--repo <repo folder>]   # per engine: ready, unavailable (with the reason), or off
```

The host needs `tar` (both engines), `npm` (codegraph) and outbound HTTPS to `github.com` (release downloads) and the npm registry (or your npm mirror, from your npm config; the lockfile's integrity is still checked). Pinned builds exist for Linux and macOS on x64 and arm64. Do not run the engines' own agent installers (`codegraph install`, `codebase-memory-mcp install`): they register MCP servers and hooks in agent configs, and brief2app calls the CLIs itself.

**When it cannot install or run.** Onboarding and `impact analyze` stop with an error that names the engine, the step and the fix, for example `codegraph 1.6.7 is required for impact analyze (engines.impact: auto) but could not be installed: npm ci: ... Fix: make the npm registry reachable and run "brief2app engines install --engine codegraph", or put codegraph 1.6.7 on PATH; or set engines.impact: off in the org config to run without it.` An engine whose index fails for every repo stops the step the same way; the engine report is still written, the system map or impact report is not. A pinned copy in the repo's `node_modules/.bin` or on PATH is used, with a warning, when the plugin copy cannot be installed (useful on air-gapped hosts, where `B2A_ENGINES_OFFLINE=1` turns downloads off). The plugin copy always comes first once it exists. A new-project run uses no engine and installs none.

**Turn off.** `off` is the only opt-out; `auto` means install and use:

```yaml
engines:
  systemMap: auto   # auto (default): install the pinned codebase-memory-mcp and use it | off | codebase-memory-mcp (same as auto)
  impact: off       # never install or run codegraph
```

**Updates are pin bumps.** brief2app never follows the engines' latest release. `node bin/brief2app.mjs engines outdated` reports newer upstream releases (read-only: `gh api repos/<repo>/releases/latest`, `npm view <package> version`; `unknown` when offline). To move to a newer release, open one plugin PR that changes, together:

1. `PINNED` in `lib/tools.mjs` (the version).
2. `PINNED_INSTALL` in `lib/tools.mjs`: for codebase-memory-mcp the release `tag` and each platform's `file` and `sha256`, copied from the release's `checksums.txt` and cross-checked with `gh api repos/DeusData/codebase-memory-mcp/releases/tags/<tag> --jq '.assets[] | [.name, .digest]'`; for codegraph, regenerate `defaults/engines/codegraph/package-lock.json` (`version` and the dependency in `package.json`, then `npm install --package-lock-only --ignore-scripts` in that folder) and check the new entries' `integrity` against `npm view @colbymchenry/codegraph@<version> dist.integrity`.
3. Check the new release still has no install script (`npm view <package>@<version> scripts`), the same archive layout, and the CLI commands the adapters call; then run the test suite.

Once that release of the plugin is installed, the next ensure installs the new version and prunes the old one. The retro may propose such a bump; it never proposes turning an engine off.

**What they may do.** Each engine runs as a foreground CLI with a timeout, without a shell. codegraph always runs with `CODEGRAPH_TELEMETRY=0`, `DO_NOT_TRACK=1`, `CODEGRAPH_NO_UPDATE_CHECK=1`, `CODEGRAPH_NO_DOWNLOAD=1` and no daemon or watcher, from the installer's version check on. Indexes go to the plugin data dir (`<data dir>/engines/<id>/index/`, else under `~/.brief2app/engines/`): codebase-memory-mcp through `CBM_CACHE_DIR`, codegraph on a `git archive` export of the commit being analysed (one export per repo, reused while the commit is unchanged). A repo's tree and `git status` are never touched. Agents read only the merged JSON; they never call an engine.

**What they change.** Engine items carry `source: engine` (or `both`) and `engine: <id>@<version>`; where an engine disagrees with the script (another repo owns the route in the OpenAPI spec, the script found the route in another file, jest does not list the test), the script wins and the conflict is listed under `engineConflicts`. Calls through the generated client, Express mount prefixes, Mongo collections and Redis keys always come from the scripts.

**Measured per run.** Every command that used or skipped an engine writes `engine-report.json`: items added, confirmed and contradicted (with up to 20 examples each), script-only items, index and query time, index size, and the downstream agent cost from the cost ledger (`null` with a reason when there is none). `node bin/brief2app.mjs engines report <run-id>` (or `--project <name>`, or `--file <path>`) prints it and joins the ledger again. There are no pass thresholds: the human judges the trial run, and the retro drafts plugin-fix proposals when an engine only adds contradictions or costs more than it adds (never `engines.<key>: off`, which stays the org's own choice; ADR-028).

**Trial onboarding run.** brief2app installs both engines on the first step:

```bash
/brief2app:onboard releasebook          # repos: releasebook, releasebook-ui, releasebook-client-js
node bin/brief2app.mjs engines report --project releasebook
#   -> .brief2app/onboarding/releasebook/engine-report.json (systemMap: codebase-memory-mcp; flows: codegraph on releasebook-ui)
#   -> the profile's system-index.json: uiFlows (router flow map of releasebook-ui), engineConflicts, crossRepoEdges
node bin/brief2app.mjs impact analyze --profile-dir <profile folder> --repos releasebook,releasebook-ui,releasebook-client-js \
  --base <PR 468 base commit> --head <PR 468 head commit> --out .brief2app/trial/impact-468.json
#   -> .brief2app/trial/engine-report.json (impact: codegraph, with base and head), to compare with what PR 468 really changed
```

## 11. Companion plugins (recommended, or required)

Two free, MIT-licensed plugins, for Claude Code and for opencode, cut the tokens developers spend (ADR-031). They are recommended by default, and an org can require them with `companions.<name>: require` (below). brief2app never calls them. A plugin cannot install another plugin, so each person installs them once.

- **ponytail** ([DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail), v5.4.0) makes the agent write only what the task needs, and never cut validation, error handling, security, accessibility or tests. Its own benchmark claims -45% tokens, -26% cost, -41% time and -53% code against the same agent without it (39 tasks in Claude Code, 5 runs each). That is ponytail's claim, not a brief2app measurement; measure your own as described below. brief2app uses it only for the developer subagents.
- **superpowers** ([obra/superpowers](https://github.com/obra/superpowers)) is used only for three skills, which load when an agent invokes them: `test-driven-development`, `systematic-debugging` and `verification-before-completion`.

**Install** (each command as its own prompt in Claude Code):

```
/plugin marketplace add DietrichGebert/ponytail
/plugin install ponytail@ponytail
/plugin install superpowers@claude-plugins-official
```

For cloud sessions, install them at project scope, as for brief2app.

**Install in opencode** (opencode 2.x; the companions' own docs):

```
opencode plugin add @dietrichgebert/ponytail
```

and for superpowers (opencode 2.0.4 or newer) add the entry `"superpowers@git+https://github.com/obra/superpowers.git"` to the `plugins` list of `~/.config/opencode/opencode.jsonc` (or the project's `opencode.jsonc`), then restart opencode. brief2app detects them from those `plugins` lists (it reads only that list) and from the plugin files and folders in `.opencode/plugins`. `PONYTAIL_SUBAGENT_MATCHER` below is a Claude Code setting; brief2app checks it only there.

**Scope ponytail to the developers.** ponytail's SubagentStart hook adds its rules to every subagent unless `PONYTAIL_SUBAGENT_MATCHER` is set. ponytail tests that regex, unanchored and case-insensitive, against the subagent's agent type. brief2app's developers are `brief2app:delivery:developer` and the generated `<repo>-developer` profiles, so set it in the `env` block of your Claude Code settings (user `~/.claude/settings.json` or the workspace's `.claude/settings.json`), then start a new session:

```json
{ "env": { "PONYTAIL_SUBAGENT_MATCHER": "(^|[:-])developer$" } }
```

This matches no other brief2app agent: not the reviewers, QA, devops-release, integrator, delivery-manager or TPM. ponytail's SessionStart hook still activates it in the main session, the orchestrator. ponytail has no setting that limits it to subagents (`PONYTAIL_DEFAULT_MODE=off` turns it off in subagents too), so brief2app's ground rules govern the orchestrator (below).

**ponytail settings** (`/plugin` → ponytail → configure): leave `webhookUrl` empty, the default, so nothing leaves the machine; with it empty, `webhookToken` and `sendNames` do nothing. `ledger` (default on) only writes a local CSV under `~/.config/ponytail/band/`.

**Do not use inside brief2app runs:** `/ponytail-task-to-pr`, which runs its own PR and review loop, and `/ponytail-review` or `/ponytail-audit`. brief2app owns the PR loop and the reviews (code, security, UX and compliance reviewers, the delivery manager). The developer profile and the build and onboard skills say so.

**superpowers' session flow does not apply.** Its SessionStart hook (on startup, clear and compact) adds the `using-superpowers` skill to the main session. That skill steers toward brainstorming, writing-plans and then executing-plans or subagent-driven-development, which conflicts with brief2app's gates, the TPM's planning and no confirmations during the build. superpowers documents no switch to turn that hook off. Instead:

- `using-superpowers` itself says user instructions (`CLAUDE.md`, `AGENTS.md`) take precedence over its skills, and that a dispatched subagent ignores it.
- The build and onboard skills' ground rules take precedence: never follow its flow or the ponytail commands above.
- The developer profile names only the three skills: `test-driven-development` for new logic, `systematic-debugging` for a failing test or CI job, and `verification-before-completion` before handing back.
- To make it explicit in the workspace, add to its `CLAUDE.md`: "In brief2app runs, do not follow superpowers' using-superpowers, brainstorming or planning flow; brief2app's rules apply."

**Setup check.** `companions.<name>` takes `recommend` (default), `require` or `off`, per plugin:

```yaml
companions: { ponytail: recommend, superpowers: recommend }   # default; require: refuse to start until installed; off: no warning for that plugin
```

- `recommend`: `init-run` lists a non-blocking warning when the plugin is not installed (Claude Code: its installed-plugins list; opencode: its plugin config), when it cannot tell (a config file that cannot be parsed: unknown is never counted as installed), or, in Claude Code, when ponytail is installed and `PONYTAIL_SUBAGENT_MATCHER` is unset, invalid or does not scope it to the developers. `onboard preflight` lists the same as `missingCompanions` and `unknownCompanions`, with each plugin's install steps for the running CLI. The run starts either way.
- `require` (human decision 2026-12-31): `init-run`, `resume`, `onboard preflight` (`blocked: true`, exit code 1) and `onboard init` refuse to start or continue until each required plugin is detected as installed. The message names each missing plugin with the install steps for the running CLI and says to restart it. A runtime that cannot be asked counts as missing. brief2app still installs nothing: the human installs, restarts and runs the same command, which resumes. To lift it, set the plugin to `recommend` or `off`. A run that already started keeps the org config it started with for its other settings; `resume` checks that stored config, so a new `require` reaches it at the next `init-run`.
- `off`: no warning and no requirement.

**Measure the saving.** `brief2app cost report <run>` already gives USD and tokens per task, per role and per merged PR (section 5). To compare:

1. Run a few comparable developer tasks with ponytail scoped as above.
2. Run a few without it, with `PONYTAIL_SUBAGENT_MATCHER` set to a regex no agent matches (for example `^$`) in a fresh session. `init-run` warns about it; that is expected.
3. Compare `byTask.<task-id>` (`usd`, `outputTokens`) and `prs[].usd` in each run's `artifacts/cost-report.json`, keeping in mind tasks differ in size.

ponytail's own band and board count whole sessions, not brief2app tasks, so use the cost report for the comparison.

## 12. Proof of each change (pull request artifacts)

Every task PR publishes a `verification-report` pull request artifact for its head commit (ADR-033, [PROOF.md](PROOF.md)). It is on by default for new runs:

```yaml
proof:
  required: true               # false: no proof is asked for or checked
  humanApproval:               # a human signs off each head's report, separate from the PR review (off by default)
    required: false            # true: WAIT until the label is added after the head's proof was published
    label: proof-approved      # only the human adds it; proof publish creates it and removes it on a new report
    comment: true              # proof publish posts or updates one sticky comment asking for the sign-off
  artifactName: verification-report
  whenUnavailable: comment     # comment | block | skip, when artifacts cannot be used
  types:
    ui: { minAttachments: 1 }                # images the Screenshots section holds
    api: { minRequests: 1 }                  # request lines in the Flow proof section
    script: {}                               # scripts, CLIs, jobs, migrations: a Run transcript section
    ci: { extraSections: [Rollback] }        # extraSections work for every type
```

One human step per GitHub account the runs use: **Settings > Feature preview > Pull Request Artifacts > Enable** (public preview, per user). Without it, `whenUnavailable` decides: `comment` (default) has the developer post the report as a PR comment marked for the head; `block` holds the PR at `WAIT` for you to enable the preview; `skip` asks for no proof. A run whose effective config was written before this key existed is not held back; `brief2app proof enable <run-id>` turns proof on for it (add `--human-approval` for the sign-off).

Every report also holds a **Before and after** section: base-branch screenshots, responses or command output next to the head's ([PROOF.md](PROOF.md#before-and-after)). With `humanApproval.required: true` you read each report and add the `proof-approved` label to sign it off; review comments ask for changes instead ([PROOF.md](PROOF.md#human-sign-off)). The label counts only for the report it was added after, so a new push asks again.
