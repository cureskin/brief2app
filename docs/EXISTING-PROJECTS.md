# brief2app for existing projects: onboarding and change impact

Status: agreed design, first version. Source discussion: the "brief2app for existing projects: onboarding stage" draft.

## Goal

brief2app takes requests (feature, bug, production fix, refactor) on an existing multi-repo project, not only new apps. A one-time onboarding stage reads the repos and writes a project profile. Every later request starts from that profile instead of rediscovering the project.

## What is different about an existing project

- Code and conventions exist; developers follow them, not choose them.
- Conventions differ from the org config, and within the project. The org config holds the structure wanted for new projects. An existing project may use another layout, often several (one repo per style era, or old and new folders side by side).
- Architecture exists, often undocumented, and must be found in code.
- A change can break a flow nobody mentioned: a straightforward requirement can touch a shared helper, a contract or a table another flow depends on.
- CI, environments, deployments and release rules exist and are fixed by the org.
- Tests have a baseline: slow, flaky, or failing locally for setup reasons.
- Humans open PRs in the same repos in parallel.
- Requests are smaller and more varied.

## When the project and the org config differ

Onboarding records the conventions the project actually uses, per repo and, where one repo mixes formats, per folder. The org config is not forced onto existing code.

| Kind of rule | Who wins in an existing project | Examples |
| --- | --- | --- |
| Structure and style | The project's recorded convention for that repo or folder | Folder layout, file naming, helper and test style, lint config, mock style |
| New code with no local convention | The org config | A new repo, a new top-level module, a new kind of file |
| Policy | The org config, always | Security, compliance, PR and review rules, secrets, release gates, locked org keys |

Developers follow the code nearest to their change: folder convention, then repo, then org. Where a repo mixes formats, the profile names the preferred one for new files. Moving old code to the org structure is never a side effect of a request; onboarding lists the gaps so the human can schedule refactor tasks.

## Scripts first, agents for judgement

Every fact a script can collect is collected by a script, deterministically and without an LLM; agents read the script's JSON and add only what needs judgement. This keeps onboarding and impact analysis cheap, repeatable and checkable.

| Producer | Script (`brief2app ...`) | Agent adds |
| --- | --- | --- |
| Repo reader | `onboard facts`: package.json scripts and dependencies, lockfile type, nx.json and project.json, tsconfig, jest/vitest/playwright configs, `.github/workflows` job and check names, AGENTS.md/CLAUDE.md files, ports, OpenAPI operations, folders, and a repo-map seed | Purpose, conventions per folder (sampled source files) with the format preferred for new files, org-config gaps, test baseline |
| System mapper | `onboard system-index`: `nx graph`, the module import graph (the TypeScript compiler API of the repo, else a static import scan), OpenAPI contracts, operationId to generated client method map, and with ast-grep Express routes, Mongo collections and Redis key prefixes; the calls, contracts, data stores, queues, deployments, jobs, routes and dependency index of `system-map.json` | Repo roles, the main user flows with entry points, paths and covering tests |
| Impact analyst | `impact analyze --base/--head` or from a seed: git diff, the plugin's own OpenAPI spec diff with breaking-change rules, client methods and call sites across the workspace repos, the dependency index, `nx show projects --affected`, related tests (`jest --listTests --findRelatedTests`, else a static import scan), flow lookup | The seed (where the request lands) from the profile only; then why, risk, `mayChange`, predicted files, data/queue/config/job dependents and gaps; never explores files, never drops what the script found |
| Decisions | `adr index`, `adr check`, `adr for-files` | The recorded decisions themselves (MADR 4.0) |

**External tools: few, popular, free.** The rule: a third-party tool needs about 15k+ GitHub stars and must be free and open source; no paid or noncommercial tools or services. The tools the scripts use:

| Tool | Used for | When missing |
| --- | --- | --- |
| Nx (the repo's own) | `nx graph --file` (project graph of the dependency index), `nx show projects --affected` | recorded `unavailable`; the import graph still runs |
| TypeScript compiler API (the repo's own `typescript` package) | module resolution for the import graph (tsconfig `paths`, `baseUrl`, extensions) | a static scan of relative imports |
| ast-grep (optional; `ast-grep`, or `sg` when its `--version` says ast-grep, repo-local or on PATH) | Express routes, Mongo collection names and Redis key prefixes into `routes` and `dataStores[].entities` | recorded `unavailable`; no routes or entities, nothing else changes |
| Jest / Vitest (the repo's own) | related tests (`jest --listTests --findRelatedTests`) | a static import scan |

Breaking OpenAPI changes come from the plugin's own spec diff, not a tool: a removed or renamed operation, an operation moved to another path or method, a removed or newly required parameter or request field, a newly required request body, a removed success response or response field, and a changed type are breaking; new optional fields, descriptions and deprecation are not. The plugin adds no npm dependency for any of this and installs none of these tools (the two code-graph engines below are the exception): a tool is used only when the repo (`node_modules/.bin`, `node_modules/typescript`) or PATH already has it, and a missing one is recorded as `unavailable` with the reason.

**Code-graph engines (ADR-029, ADR-030).** codebase-memory-mcp (for the system map) and codegraph (for impact and the router flow map) are required. brief2app installs each at its pinned version into its plugin data dir (`<data dir>/engines/<id>/<version>/`, integrity-checked, never global, never `npx`), first thing in `onboard init`, `onboard system-index`, `impact analyze` with a diff, and `init-run --project` / `resume`; this is a no-op when the pinned version is present, and a plugin release that bumps a pin re-installs it and prunes the old one. They only add to the scripts' results:

| Engine | Adds | When it cannot be installed or run | When off |
| --- | --- | --- | --- |
| codebase-memory-mcp 0.13.0 (`engines.systemMap`) | cross-repo HTTP links to `calls` and route-to-handler edges to `routes`, from one combined index of all onboarded repos (`crossRepoEdges: unavailable` when it cannot be built) | onboarding stops with an error naming the engine, the step and the fix (a run only warns: it does not use this engine) | the system map is the scripts' alone |
| codegraph 1.6.7 (`engines.impact`, telemetry always off) | dependents of the changed declarations and affected tests to `impact analyze`; the router flow map of UI repos to `system-index.json` `uiFlows` | onboarding, `impact analyze`, `init-run --project` and `resume` stop with that error | the impact report is the script's alone |

Engine items carry `source: engine` (or `both` when the script found them too) and `engine: <id>@<version>`; where an engine disagrees with the script, the script's item stays and the conflict is listed under `engineConflicts`. Calls through the generated client, Express mount prefixes, Mongo collections and Redis keys stay with the scripts. Each use or skip is measured in `engine-report.json` (items added, confirmed and contradicted with examples, time, index size and downstream cost) for the human's trial and the retro. Setup and the trial command: [ORG-SETUP.md](ORG-SETUP.md#10-code-graph-engines-required-installed-by-brief2app).

**Agent-neutral by design.** The plugin may later run with other coding agents (for example opencode), so the scripts are plain CLIs with JSON output, the profile is JSON, YAML and Markdown, and repo conventions are written as `rules/<repo>/AGENTS.md` plus path-scoped Markdown rules (`paths:` frontmatter, the format of Claude Code's `.claude/rules`, readable by any agent). A repo's `CLAUDE.md` may simply point to its `AGENTS.md`. No step depends on a Claude-only feature where a neutral option exists.

## The onboarding stage (`/brief2app:onboard`)

Seven steps, once per project, ending at one human gate, G0.

**Preflight, before step 1.** `onboard preflight` reads, without installing or writing anything, what onboarding needs and what the org recommends or requires: the pinned engines (`present`, or `will-install` by `onboard init`) and the companion plugins (ADR-031), detected in Claude Code and in opencode, with the install steps of the CLI that runs it. When a recommended companion is missing, the skill asks the human once to install it first (a plugin cannot install another) or to continue without it; one the CLI could not check is reported as unknown, never as installed. When the org requires one (`companions.<name>: require`) and it is not detected, `preflight` returns `blocked: true` (exit 1) and the skill stops with the install steps: `onboard init` refuses too, until the human has installed it and restarted the CLI. **Resume with the same command:** `/brief2app:onboard <name>` and `onboard init --project <name>` on a project already being onboarded resume it (`resumed: true`, the `next` step and any `interrupted` ones) instead of failing; only a different repo list needs `--restart`.

1. **Point at repos:** the human names the project and its repos (cloned side by side in one workspace folder); the org config is loaded. Missing repos are reported, not cloned.
2. **Read each repo**, in parallel, from a pinned snapshot (`onboard snapshot`): the facts script first (stack, commands, affected-test selectors, CI check names, ports, existing `AGENTS.md`/`CLAUDE.md` files), then a reader per repo for the conventions (per folder where a repo mixes formats, with the preferred one for new files, written as path-scoped rules), gaps from the org config and the test baseline (known local failures, flaky tests).
3. **Map the system and its flows:** the system-index script writes which repo calls which, contracts (OpenAPI, generated clients and their methods), data stores, queues, deployments and a dependency index; the mapper adds a flow map (main user flows, their entry points and the code paths they pass through).
4. **Record decisions:** ADRs only for load-bearing decisions (auth, data ownership, contract and release flow), marked "recorded from existing code", as MADR 4.0 Markdown with a `paths` frontmatter key and an `index.md` per ADR folder, so `brief2app adr for-files` can list the decisions that govern the files a task touches.
5. **Compliance facts:** the org's compliance frameworks apply by default. The compliance officer only reads app facts from the code (personal data, payments, auth) so the right controls and `compliance-<domain>` agents are generated. Only new changes are checked; a one-time list of applicable controls goes to the human to schedule.
6. **Agents and scripts:** generate `<repo>-developer` agents, plus project-specific scripts. `compliance-<domain>` agents are generated per run from the stored compliance profile, and the impact analyst is a plugin agent.
7. **Smoke task per repo:** a no-op branch proves worktree, install, affected tests and push work (push is optional / dry-run if the org forbids it), so permission and tool gaps show before real work.

G0: one gate on the whole profile diff, approved by the approvers the org config lists for the project. "Approve with changes" re-runs only the named steps.

## A whole workspace, one repo at a time, and how repos link

**Every repo of a workspace.** `onboard init --project <name> --all [--exclude a,b]` takes every git repo side by side in the workspace folder, so the human does not list them. The output says what it left out and why: the plugin's own checkout or fork (matched by the org's `selfImprove.target`, its fork remote, or a checkout of the plugin repo), folders that are not git repos, and the folders named in `--exclude`. The org knowledge repo is a repo like any other and is included unless excluded. The repo list is kept in the onboarding state and written as `projects.<name>.repos` for the org file (see below).

**Progress per repo.** `onboard status <name>` lists each repo's status in order `pending`, `snapshot`, `facts`, `read`, `mapped`, `agents`, `done`, with the commit it was onboarded at and when (`done` is set by the G0 approval). For an `--all` project it also lists `newRepos` (git repos now in the workspace that the project lacks) and, apart, the `excluded` ones. The session start, `init-run` and the PR digest each warn once per set of new repos, so a repo cloned later is not forgotten.

**Add repos later, one at a time or together.** `onboard init --project <name> --add <repo>[,<repo>]` (or `onboard add <name> <repo>`), and `--add-new` for every new repo, work for any project: a project may start with one repo (`--repos a`) and grow with `--add b`, then `--add c`. Only the added repos are read, snapshotted, mapped to agents and smoke-tested; the system index, links and flows run again over the whole set; everything else is kept. G0 shows a diff like `--refresh`, with the new repos (`reposAdded`) and the links that changed. Adding a repo that is already onboarded is a no-op with a message; a folder that does not exist, or is not a git repo, is reported as missing and nothing is cloned or changed. Before G0 was first approved, repos that were not read yet are worked on together with the new one.

**How repos link, in the org file.** `projects.<name>.links` is a list of `{from, to, kind, via}`. `kind` is one of `calls-http`, `generated-client`, `shared-store`, `queue`, `deploys` or `ci-workflow`; `via` is a short piece of evidence (the operationIds of a generated client, a collection or store, a queue, a workflow file). Links come only from the scripts: the system index and map (calls, contracts and their generated clients, data stores, queues) and the repos' workflow files (a workflow that calls or deploys another repo of the project). The system mapper may correct a link with a reason (`link-corrections.json`: remove it, or change its kind or evidence); it can never add one. `onboard links <name>` prints them.

**Written as a proposal, never pushed.** G0 shows the proposed change to the org config (`orgConfig` in the gate output: the diff of `projects.<name>.repos` and `links`). A local org file is updated in place after G0 is approved, and only if it is still the file the proposal was made against; the edit touches only the project's lines and keeps comments and formatting. The proposal is bound to the gate that showed it (its digest is stored with the pending approval): one changed afterwards refuses the approval until `onboard gate` is run again. A project that defines a YAML anchor other projects may read through an alias is never edited in place: it gets the proposal file and instructions instead. A `github:` org config (or any other that brief2app cannot write) gets `org-config.proposal.yaml` in the onboarding folder and instructions to merge it and open a PR there. `onboard org-config <name>` prepares it again.

## What onboarding produces

| Output | Scope | Content | Home |
| --- | --- | --- | --- |
| Project config | Project | Repos, default branches, stacks, environments, deployments (existing `project-config` schema) | Org knowledge repo, next to the org config |
| Repo facts | Per repo | What the facts script read (regenerable) | Workspace `.brief2app/onboarding/<name>/facts/`, not committed |
| Repo map | Per repo | Purpose, stack, conventions, org-config gaps, commands, affected-test selectors, CI checks, ports, test baseline, flaky tests, recorded commit | Org knowledge repo, one file per repo |
| Repo rules | Per repo | `rules/<repo>/AGENTS.md` (at most 200 lines) and one path-scoped rule per folder convention | Org knowledge repo |
| System index and map | Project | `system-index.json` (tools run, specs, client methods); `system-map.json`: repo calls, contracts, data stores, queues, dependency index (script-owned), flow map with entry points | Org knowledge repo |
| Recorded ADRs | Project | Load-bearing decisions found in code, `adr/NNNN-<title>.md` (MADR 4.0, `paths`) and `adr/index.md` | Org knowledge repo, or the repo's ADR folder |
| Developer agents | Per repo | `<repo>-developer` built from the repo map and org coding standard | Workspace `.claude/agents`, regenerated, not committed |
| Compliance profile and agents | Project | App facts, org frameworks, `compliance-<domain>` agents | Profile in org knowledge repo; agents regenerated |
| Project scripts | Project | Only project-specific recurring steps; generic ones (PR check, merge-and-cleanup, ports) live in the plugin | Org knowledge repo |
| Learned rules | Project | Rules from human decisions (e.g. "tests use a fixed clock", "restore replaced methods") fed into briefs | Org knowledge repo |
| Smoke result | Per repo | Proof the dev loop works | Run artifacts only |

A project is a named set of repos; a repo can belong to several projects and its repo map is shared.

## Change impact (blast radius)

For existing projects the discovery personas are dropped and replaced by an **impact analyst**. On a running project the bigger risk is a change that is correct for its own requirement and breaks a different flow.

- **Seed:** the analyst places the request in the profile (`impact-seed.json`: units and OpenAPI operations), reading only the profile.
- **Script** (`brief2app impact analyze`), from the seed or a real diff, traces from each place the change will touch: code callers across repos; contracts (endpoints and consumers, generated clients, events and queue messages with producers and consumers); data (tables, collections, cache keys with readers and writers); user flows through the touched code; config and jobs (feature flags, cron jobs, workers).
  The script follows code, contracts, client methods, the dependency index, Nx and test relations; the analyst then adds the data, queue, config and job dependents the map shows, and the judgement (risk, may change, predicted files).
- **Writes:** `impact-report.json`: touched units, direct and indirect dependents, flows at risk, repos touched, tests already covering each, gaps, and an `analysis` block (refs, changed files, operations, which tools ran or were unavailable).
- **Used by the run:**
  1. Requirements get a regression check per flow at risk.
  2. The plan includes every repo the report names and a regression-test task per gap.
  3. On each PR the actual diff is compared with the report; a file outside the predicted impact is flagged for review and recorded next to the report (`impact-drift.json`); `impact analyze --base --head` and the analyst's judgement pass update the report when the change there is right.
  4. The human sees the flows at risk at the plan gate as one short list.
- Runs for every request size; only depth changes.

## How a request runs after onboarding

| Request | Impact analysis | Requirements | Architecture | Gates | Build |
| --- | --- | --- | --- | --- | --- |
| Bug or production fix | Flows through the fixed code, regression check each | One-paragraph problem and acceptance check | Skipped | One plan approval | TPM briefs, one developer per repo touched |
| Small feature (1-2 repos) | Full report for touched repos | Short `requirements.json` | Delta only | One combined scope and plan approval | Continuous flow |
| Large feature | Full report across the project | Full | Delta against the system map | G1 and G2 as today | Continuous flow |
| Refactor or tech debt | Full report; every flow at risk gets a regression test first | Goal and "no behaviour change" check | Delta if structure changes | One plan approval | Continuous flow, extra regression tests |

The TPM decides the size at intake from the brief and the profile; the human can override at the first gate. Every path keeps the org's PR rules, reviews and human-guided release. The TPM lists open human PRs that touch the same files as a planned task and flags the overlap.

## Keeping the profile current

- The profile records the commit it was read from per repo. At intake each run compares each repo's default branch with it; changed package scripts, CI workflows, `CLAUDE.md` or `AGENTS.md` files, or a new repo mark it stale.
- Stale: re-read only changed repos, regenerate their agents and scripts, show the diff at the first gate (the refresh's G0, before the run starts). No full re-onboarding.
- Learned rules: a human decision during a run becomes a learned rule through the retro or a small PR to the profile.
- Full re-onboarding only on request or when the stack changes. A repo added later is not a re-onboarding: `onboard init --add <repo>` reads only it (see above).
- Either CLI continues it: onboarding started under Claude Code resumes under opencode (and the other way round) with the same `onboard init --project <name>` command, because the state is in the project's `.brief2app/` and the runtime that did a step is only recorded ([ADR-038](DECISIONS.md)).

## Decided

1. Project conventions win for structure and style; the org config wins for policy and for new code with no local convention.
2. The org's compliance frameworks apply by default.
3. Discovery personas are dropped for existing projects; an impact analyst works out each change's blast radius.

## Defaults for the first version

1. A project is a named set of repos; a repo can be in several projects.
2. Repos cloned side by side; missing ones are reported.
3. TPM flags overlap with open human PRs.
4. Test baseline recorded at onboarding; CI judges merges.
5. Deploy and release steps recorded for reference; releases stay human-guided.
6. G0 approved by the project approvers in the org config.
7. Generic scripts (PR check, merge-and-cleanup, ports) live in the plugin.
8. Separate `/brief2app:onboard` skill; profile in the org knowledge repo.

## First version: how it is built

- `/brief2app:onboard` (`skills/onboard`) runs the seven steps from the main thread; `brief2app onboard ...` keeps the step state in `.brief2app/onboarding/<name>/` and the profile in the profile folder (`projects.<name>.profileDir`, default `.brief2app/projects/<name>`). brief2app does not commit or push the profile; the human commits it to the org knowledge repo.
- Scripts: `onboard snapshot` (pinned default-branch commit, a clean checkout or a detached worktree), `onboard facts`, `onboard system-index`, `impact analyze`, `adr index|check|for-files`. `onboard check` refuses a system map whose script-owned parts differ from `system-index.json`, rules that miss a folder convention, and recorded ADRs that are not MADR files; `impact check` refuses a report that drops what the script found.
- Agents: `repo-reader` (step 2), `system-mapper` (step 3), the architect in recorded-decisions mode (step 4), the compliance officer in onboarding mode (step 5), `impact-analyst` per request (seed and judgement passes, tools Read and Write only). `brief2app onboard agents` writes the `<repo>-developer` profiles from the repo maps and rules.
- G0 binds to `project-profile.json`, a manifest of every profile file's SHA-256 and every repo's recorded commit and watched-file digests, with the existing approval log (`approvals.jsonl` in the profile folder). Editing any file invalidates it; "approve with changes" does not count as approved.
- `init-run --project <name>` refuses unless G0 is approved and the profile is current (no stale, missing or new repo). Watched files: `package.json` scripts, `.github/workflows/*.yml`, `CLAUDE.md` and `AGENTS.md` files. A commit that changes none of them leaves the profile current.
- Request sizes: the TPM proposes one at a `triage` step, recorded with `brief2app request-size` (changeable until the first G1 or G2 decision). For `bug`, `small` and `refactor` the scope is approved with the plan at G2; the CLI runs G1's checks there and records G1 with the same decision.
- Checks in code: one requirement with `origin: impact:<FLOW-ID>` per flow at risk; a plan task in every repo of the report (owner `<repo>-developer` or a `<repo>:` title) and a task naming each gap id (for a refactor also each flow id); every org compliance framework applies; `brief2app human-prs` matches open human PRs against the plan's files; `impact diff` and `review-scope` list changed files outside the prediction.

