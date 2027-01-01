# brief2app

[![CI](https://github.com/flashsprintsolutions/brief2app/actions/workflows/ci.yml/badge.svg)](https://github.com/flashsprintsolutions/brief2app/actions/workflows/ci.yml) [![codecov](https://codecov.io/gh/flashsprintsolutions/brief2app/graph/badge.svg)](https://codecov.io/gh/flashsprintsolutions/brief2app)

A Claude Code and opencode plugin that takes an app brief to a built, reviewed and released application through a team of role subagents and five human approval gates.

```
brief.md ─► discovery (personas, researcher, skeptic) ─► requirements ──G1──►
architecture ─► phased plan + cost forecast ──G2──► per phase: build (parallel
developers in worktrees) ─► merge ─► QA + code + security review ──G3──►
release ──G4──► retro ─► self-improvement PR ──G5──►
```

No code is written before G2: the `policy-guard` hook blocks edits outside `.brief2app/` until the full plan is approved.

## Install

```sh
claude plugin marketplace add https://github.com/flashsprintsolutions/brief2app
claude plugin install brief2app@brief2app
```

Requires Claude Code ≥ 2.1.323 and Node 22.8+. Runtime dependencies (ajv, yaml) are installed into the plugin data directory on first session start.

To pick up new releases, turn on auto-update for this marketplace in `/plugin` → Marketplaces, or run `claude plugin update brief2app@brief2app`. Orgs can pin a version through managed settings.

### opencode

brief2app also runs on opencode 2.x, installed and updated by opencode's own plugin manager:

```sh
opencode plugin add github:flashsprintsolutions/brief2app#main     # install (a private fork: git+ssh://git@github.com/<owner>/brief2app.git#main)
opencode plugin update brief2app                                   # update now; it also updates by itself at startup and every 24 hours
```

The plugin registers the agents, skills and slash commands (`/brief2app-build`, ...) and runs the guards, with nothing copied into your project. Options (`orgConfig`, `selfImprove`, the same two as Claude Code's), the versions to follow (`#main`, a `#semver:` range or a release tag `brief2app--v<version>`), moving from the file-copy install, what works on each runtime, the limits and the check to run with a model are in [docs/OPENCODE.md](docs/OPENCODE.md). Claude Code's install and update (above) are unchanged. `node bin/brief2app.mjs opencode install --project <your-app-dir>` remains as the file-copy fallback.

For cloud sessions, install at project scope (`--scope project`), because user-only plugins do not load there.

Agents and skills a run generates (`<repo>-developer`, `compliance-<domain>`, the opencode install) record what they came from: after a plugin update `brief2app agents status` lists the stale ones and `brief2app agents refresh` regenerates them (a `.new` beside a hand-edited file, nothing under a running agent); it runs by itself at session start unless the org config sets `agents.autoRefresh: false` ([docs/AGENT-REFRESH.md](docs/AGENT-REFRESH.md)).

One project folder serves Claude Code and opencode: generated agents are written for both, and agents, commands and skills you add to one are mirrored to the other (`brief2app runtimes sync`, automatic at session start; [docs/OPENCODE.md](docs/OPENCODE.md#using-both-clis-in-one-project)). A plugin update that changes what is on disk ships a versioned migration that runs, with a backup, before the next task starts (`brief2app setup status|migrate|rollback`, org config `setup.autoMigrate`; [docs/AGENT-REFRESH.md](docs/AGENT-REFRESH.md#after-a-plugin-update)).

Developer agents learn from reviews: a `migration-developer` profile covers structural changes that keep behaviour (moves, renames, consistency), and every developer-type agent reads and records short lessons in one file under `.brief2app/lessons/` that Claude Code and opencode share. Agents never edit profiles; `brief2app lessons add|list|show|remove` validates what is stored, and `pr-digest` lists new lessons. See [docs/LESSONS.md](docs/LESSONS.md).

Companion plugins (ponytail for the developer subagents, and three superpowers skills) cut developer tokens, in Claude Code and in opencode. They are recommended by default and an org can require them (`companions.<name>: require`); install them once yourself, since a plugin cannot install another. See [docs/ORG-SETUP.md](docs/ORG-SETUP.md#11-companion-plugins-recommended-or-required).

## Use

| Command | What it does |
|---|---|
| `/brief2app:build brief.md` | Start a run. `--org-config <ref>` sets the org config, `--headless` writes a pending gate and exits instead of asking |
| `/brief2app:build --resume <run-id>` | Continue a run from its last checkpoint |
| `/brief2app:approve <run-id> G2` | Approve or reject a pending gate (also for headless runs) |
| `/brief2app:status [run-id]` | Run progress, budget and next step |
| `/brief2app:discover brief.md` | Run requirement-gap discovery only |
| `/brief2app:config show\|validate\|init` | Effective org config with provenance |
| `/brief2app:retro <run-id>` | Retro and self-improvement proposals |
| `/brief2app:onboard <project> --repos a,b` | Onboard an existing multi-repo project once: repo maps, system and flow map, recorded decisions, per-repo agents, G0 |
| `/brief2app:build brief.md --project <project>` | Run a request (feature, bug, production fix, refactor) on an onboarded project |

The skills call the deterministic CLI (`node bin/brief2app.mjs help` lists its commands), for example `brief2app watch-prs <run-id>`, the read-only PR poller of the continuous delivery flow and `brief2app agents-health <run-id>` (stalled subagents), both without model tokens (see [docs/ORG-SETUP.md](docs/ORG-SETUP.md)).

Run state lives in `.brief2app/runs/<run-id>/`, which is gitignored. Create `.brief2app/STOP` to halt a run within one tool call.

## Existing projects

brief2app also takes requests on an existing multi-repo project. `/brief2app:onboard <project>` reads the repos once (cloned side by side in the workspace) and writes a project profile: one repo map per repo (stack, the conventions actually used, per folder where a repo mixes formats, with the one preferred for new files, gaps from the org config, commands, affected-test selectors, CI checks, ports, the test baseline and flaky tests, the commit it was read from), a system map (repo calls, contracts and generated clients, data stores, queues, a dependency index and the main user flows), ADRs recorded from existing code and the compliance facts. The project approvers from the org config (`projects.<name>.approvers`) approve the whole profile at one gate, G0. A smoke task per repo proves the dev loop (worktree, install, affected tests, push) first.

Onboarding and impact analysis are script first: `brief2app onboard facts`, `onboard system-index` and `impact analyze` collect the facts deterministically (package scripts, Nx, test configs, CI checks, OpenAPI specs and generated clients, git diffs, related tests), using Nx, the TypeScript compiler API, ast-grep (optional) and Jest/Vitest only when the repo or PATH already has them, plus the plugin's own OpenAPI breaking-change diff, and the agents add only judgement. Third-party tools need about 15k+ GitHub stars and must be free and open source (no paid or noncommercial tools); codebase-memory-mcp (system map) and codegraph (impact and UI router flows, telemetry off) are required engines that brief2app installs and updates itself, at pinned versions and integrity-checked, into its data dir (ADR-030; `engines.<key>: off` opts out). Their items are tagged by source with the scripts winning any disagreement, and measured per run in `engine-report.json` (ADR-029). The outputs are plain JSON and Markdown, with repo conventions as `AGENTS.md`-style rules, so other coding agents can use them too. Recorded decisions are MADR 4.0 files with `paths`; `brief2app adr for-files` lists the ones a task's files fall under.

Each later request starts from the profile. An `impact-analyst` replaces the discovery personas: on top of the `impact analyze` report it judges the change's blast radius (callers across repos, contracts, data, flows, config and jobs) in `impact-report.json`. Requirements get one regression check per flow at risk, the plan covers every repo it names with a regression-test task per test gap, each PR's diff is compared with the prediction, and the TPM flags open human PRs that touch the same files. The request size (bug, small, large, refactor) decides the depth and the gates: only a large feature keeps G1 and G2; the others get one combined approval. Project conventions win for structure and style (folder, then repo, then org); the org config wins for policy and for new code with no local convention; the org's compliance frameworks apply by default. A run refuses a stale profile (changed package scripts, CI workflows or `CLAUDE.md`/`AGENTS.md` files, or a new repo) until `/brief2app:onboard <project> --refresh` re-reads only the changed repos. Design: [docs/EXISTING-PROJECTS.md](docs/EXISTING-PROJECTS.md).

## Org config

Org standards (locked frameworks, licence denylist, coverage, budgets) come from a YAML file. It can be a local path, an https URL, or `github:owner/repo/path@ref` with an optional `#sha256=` pin.

The file is set with `--org-config`, `BRIEF2APP_ORG_CONFIG`, the plugin's `orgConfigPath` option, the one remembered from an earlier `--org-config` (`.brief2app/org-config-source.json`), `.brief2app/org-config.yaml`, or managed settings.

See [docs/ORG-SETUP.md](docs/ORG-SETUP.md) and [templates/org-config.example.yaml](templates/org-config.example.yaml).

## Compliance

The plugin ships a catalogue of common frameworks: security (ISO27001, ISO27017, ISO27018, SOC2, NIST-CSF, NIST-800-53, CIS-Controls, OWASP-ASVS, CSA-CCM, FedRAMP, CMMC, Essential-Eight, NIS2, DORA, SOX-ITGC, SAMA-CSF, MAS-TRM), privacy (DPDP, GDPR, UK-GDPR, CCPA-CPRA, LGPD, PIPEDA, PDPA-SG, APP-AU, POPIA, PIPL, APPI, ISO27701) and sector (HIPAA, HITRUST, PCI-DSS, GLBA, FERPA, COPPA, EU-AI-Act, ISO42001). None is on by default: an org lists the ones its apps follow, for example:

```yaml
compliance:
  frameworks: [SOC2, GDPR]       # ids from defaults/compliance/frameworks/; an unknown id is a config error
  lock: true                     # a project or brief cannot drop a framework or loosen blockOn
  blockOn: [blocking]            # finding severities that block a gate or a merge (default)
```

Frameworks overlap a lot, so controls are written once. [defaults/compliance/controls/](defaults/compliance/controls/) holds one deduplicated control library per domain (privacy, appsec, identity, logging, data, ops, thirdparty): each control has a stable id (`PRIV-CONSENT-01`, `IAM-AUTHZ-01`, `LOG-EVENTS-01`), its check, evidence and stage, an `Applies when` condition on the app profile, and the clause of every framework it satisfies (`ISO27001 A.8.15; SOC2 CC7.2; NIST-800-53 AU-2, AU-3, AU-12; ...`). Mappings the plugin is not sure of are marked `[verify]`. Each file in [defaults/compliance/frameworks/](defaults/compliance/frameworks/) holds a framework's applicability rules, the common controls it needs and only the controls unique to it (domain `sector` and others).

With frameworks set, a run adds a `compliance` step after intake. The orchestrator asks a short questionnaire (audience, personal data, where the people and the data are, third parties, feature facts such as payments, AI, file uploads, public sign-up, multi-tenancy, a mobile app, data sharing and cross-border transfers, automated decisions, marketing, children's data, authentication) and writes `compliance-profile.json`; a brief can pre-fill the answers in a `compliance:` frontmatter section and add `extraFrameworks`. The `compliance-officer` decides per framework whether it applies and why, infers missing facts from the brief (each marked as inferred), records any control it excludes beyond the conditions with a written reason, and lists the compliance NFRs (`compliance-plan.json`).

`brief2app compliance agents <run>` then works out the app's controls in plain code: the union of the controls the applying frameworks need, each once, minus those whose condition is false for this profile (billing controls for an app that takes no payments) and the officer's exclusions. It writes `compliance-scope.json` and one `compliance-<domain>` agent per domain with applicable controls to `.claude/agents/`, so a small internal app gets few agents and no two agents check the same control. Excluded controls are given to no agent but stay visible: G1 and G2 list them with reasons for the human to confirm. When the profile changes later (billing added), re-running the command hands the newly applicable controls to their domain agent. The agents check requirements before G1, the architecture before G2, every phase or matching PR during the build (blocking findings block the merge), and at release each writes its per-control results once. `brief2app compliance evidence <run>` renders `compliance-evidence-<framework>.md` for every applying framework from those results and the mappings, with a statement of applicability (`Not applicable: <reason>`) for the excluded controls. The agents check engineering controls and collect evidence; they do not give legal advice.

To add a framework, add `defaults/compliance/frameworks/<ID>.md` in the same format, map the common controls it needs (add its clauses to their `Maps` lines), and add its id to the `complianceFramework` enum in `schemas/org-config.schema.json`. The tests check that the enum equals the files, that every mapped framework exists and that every control id is unique.

## Proof of each change

Every task PR carries a `verification-report` [pull request artifact](https://docs.github.com/en/pull-requests/reference/pull-request-artifacts) for its head commit, so a reviewer sees what was checked without running the change: screenshots for UI changes, a flow transcript for API changes, command output and a reason for CI or docs-only changes. Developers write it with `b2a proof template`, publish it with `b2a proof publish` (it validates the report, masks tokens and personal data, and calls `gh pr-artifact publish`), and the PR watcher treats a missing or stale report as `ROUTE` to the developer, never `MERGE`. Pull request artifacts are a GitHub public preview: each account enables **Feature preview > Pull Request Artifacts** once. Rules, config (`proof` in the org config) and the fallback when the preview is off: [docs/PROOF.md](docs/PROOF.md).

## Docs

- [docs/ORG-SETUP.md](docs/ORG-SETUP.md): roll out to an org (config, managed agents, budgets)
- [docs/EXISTING-PROJECTS.md](docs/EXISTING-PROJECTS.md): onboarding and change impact for existing projects
- [docs/FORKING.md](docs/FORKING.md): run your own fork
- [docs/PROOF.md](docs/PROOF.md): proof of each change (pull request artifacts), per change type
- [docs/SECURITY.md](docs/SECURITY.md): threat model, sandboxing, observability
- [docs/ADAPTERS.md](docs/ADAPTERS.md): neutral core and the Claude Code adapter (running on other agent terminals)
- [docs/LESSONS.md](docs/LESSONS.md): the migration developer and the lessons developer agents keep from reviews (`brief2app lessons`)
- [docs/AGENT-REFRESH.md](docs/AGENT-REFRESH.md): generated agents and skills after a plugin update (`brief2app agents status|refresh`)
- [docs/DECISIONS.md](docs/DECISIONS.md): open-question defaults and ADRs
- [docs/DEVIATIONS.md](docs/DEVIATIONS.md): where the implementation differs from the spec
- [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md): milestone → files → checks
- [docs/CI.md](docs/CI.md): CI and the release pipeline
- [docs/ADAPTERS.md](docs/ADAPTERS.md): the source layout, the policy engine and how a new CLI is added

## Develop

```sh
npm ci
npm test            # node:test, coverage gate 90% lines on lib/, hooks/, bin/, opencode/ and workflows/
npm run lint
npm run validate    # agent profiles + example artifacts against schemas
claude plugin validate --strict .
claude --plugin-dir .   # try it locally
npm run e2e             # headless end-to-end smoke run
```

Commits follow Conventional Commits; release-please derives versions from them.

## License

Apache-2.0
