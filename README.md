# brief2app

[![CI](https://github.com/flashsprintsolutions/brief2app/actions/workflows/ci.yml/badge.svg)](https://github.com/flashsprintsolutions/brief2app/actions/workflows/ci.yml) [![codecov](https://codecov.io/gh/flashsprintsolutions/brief2app/graph/badge.svg)](https://codecov.io/gh/flashsprintsolutions/brief2app)

A Claude Code plugin that takes an app brief to a built, reviewed and released application through a team of role subagents and five human approval gates.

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

For cloud sessions, install at project scope (`--scope project`), because user-only plugins do not load there.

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

The skills call the deterministic CLI (`node bin/brief2app.mjs help` lists its commands), for example `brief2app watch-prs <run-id>`, the read-only PR poller of the continuous delivery flow and `brief2app agents-health <run-id>` (stalled subagents), both without model tokens (see [docs/ORG-SETUP.md](docs/ORG-SETUP.md)).

Run state lives in `.brief2app/runs/<run-id>/`, which is gitignored. Create `.brief2app/STOP` to halt a run within one tool call.

## Org config

Org standards (locked frameworks, licence denylist, coverage, budgets) come from a YAML file. It can be a local path, an https URL, or `github:owner/repo/path@ref` with an optional `#sha256=` pin.

The file is set with `--org-config`, `BRIEF2APP_ORG_CONFIG`, the plugin's `orgConfigPath` option, `.brief2app/org-config.yaml`, or managed settings.

See [docs/ORG-SETUP.md](docs/ORG-SETUP.md) and [templates/org-config.example.yaml](templates/org-config.example.yaml).

## Compliance

An org lists the compliance frameworks its apps follow:

```yaml
compliance:
  frameworks: [ISO27001, DPDP]   # ids the plugin ships knowledge for; an unknown id is a config error
  lock: true                     # a project or brief cannot drop a framework or loosen blockOn
  blockOn: [blocking]            # finding severities that block a gate or a merge (default)
```

With frameworks set, a run adds a `compliance` step after intake. The orchestrator asks a short questionnaire (audience, personal data, where the people and the data are, third parties, automated decisions, marketing, children's data, authentication) and writes `compliance-profile.json`; a brief can pre-fill the answers in a `compliance:` frontmatter section and add `extraFrameworks`. The `compliance-officer` decides per framework whether it applies and why, picks the in-scope controls and the compliance NFRs (`compliance-plan.json`), and `brief2app compliance agents <run>` writes one `compliance-<id>` agent per applying framework to `.claude/agents/`. Those agents check requirements before G1, the architecture before G2, every phase or matching PR during the build (blocking findings block the merge), and write `compliance-evidence-<id>.md` for G4. They check engineering controls and collect evidence; they do not give legal advice.

Each framework is one file in [defaults/compliance/](defaults/compliance/): applicability rules and controls with stable ids, the stage that checks each, and the evidence it needs. To add a framework, add `defaults/compliance/<ID>.md` in the same format and its id to the `complianceFramework` enum in `schemas/org-config.schema.json`.

## Docs

- [docs/ORG-SETUP.md](docs/ORG-SETUP.md): roll out to an org (config, managed agents, budgets)
- [docs/FORKING.md](docs/FORKING.md): run your own fork
- [docs/SECURITY.md](docs/SECURITY.md): threat model, sandboxing, observability
- [docs/DECISIONS.md](docs/DECISIONS.md): open-question defaults and ADRs
- [docs/DEVIATIONS.md](docs/DEVIATIONS.md): where the implementation differs from the spec
- [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md): milestone → files → checks
- [docs/CI.md](docs/CI.md): CI and the release pipeline

## Develop

```sh
npm ci
npm test            # node:test, coverage gate 90% lines on lib/ and hooks/
npm run lint
npm run validate    # agent profiles + example artifacts against schemas
claude plugin validate --strict .
claude --plugin-dir .   # try it locally
npm run e2e             # headless end-to-end smoke run
```

Commits follow Conventional Commits; release-please derives versions from them.

## License

Apache-2.0
