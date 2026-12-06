# Decisions

## Open questions from the spec: defaults taken

The spec asked these before deciding. Each one was set to the spec's assumed value or a conservative default. Each can be changed independently.

| # | Question | Decision | Where to change |
|---|---|---|---|
| 1 | Upstream licence | **Apache-2.0** | `LICENSE`, `plugin.json` `license`, `package.json` |
| 2 | Upstream GitHub owner | **flashsprintsolutions** (from the git remote) | `plugin.json` `repository`/`homepage`, README install line |
| 3 | Default `selfImprove` | **on**, and G5 human review is always required | `defaults/org-config.default.yaml`, `plugin.json` userConfig default |
| 4 | Commit `.brief2app/runs/`? | **No**. Gitignored and kept local, because runs hold transcripts-derived cost data and drafts. Approved artifacts that matter (plan, ADRs, `project-config.yaml`) are copied into the project | `lib/state.mjs` `createRun` gitignore entries |
| 5 | Evals | **None.** The plugin eval suite was removed (2026-12-02). `npm test` covers what code enforces; real runs feed improvements back through retro pull requests (G5); `npm run e2e` is the local live check | Owner decision |
| 6 | Non-GitHub forges | **GitHub only** in v1. GitLab/Bitbucket are deferred | `lib/gh-auth.mjs`, `lib/improve.mjs` |

## ADRs

### ADR-001: Plugin and marketplace in one repo
`marketplace.json` lists the plugin with `source: "./"`. This gives one tag, one release and one install line, and plugin.json is the single version source (the marketplace entry has no `version`).

### ADR-002: Orchestration in the main-thread skill, not a forked skill or agent team
Gates need AskUserQuestion, which subagents cannot use. `skills/build` therefore runs in the main thread as a state machine backed by `run-state.json`. Workflows are used only for fan-out stages: gap discovery and review.

### ADR-003: Deterministic CLI for state, hooks for policy
Everything that must be exact runs as code in `bin/brief2app.mjs` and is unit-tested: state transitions, approvals, hashes, budgets, config merge and plan checks. Prompts decide content. Hooks enforce rules, whatever the prompt says.

### ADR-004: Hash-chained approvals
Each approval records the artifact SHA-256. Validity chains G1 → G2 → G3 (per phase) → G4. Editing an approved artifact invalidates that gate and the gates after it, without any extra bookkeeping.

### ADR-005: Session-owned run lock
A short-lived CLI process cannot own a lock by PID. The lock is therefore keyed to the Claude session ID, renewed on every step, and treated as stale after 2h. A headless gate releases the lock so a later session can resume.

### ADR-006: Runtime dependencies in `CLAUDE_PLUGIN_DATA`
The plugin cache directory may be read-only or replaced on update. A SessionStart hook runs `npm ci --omit=dev --ignore-scripts` into the data dir. The install is keyed on the lockfile hash, so it runs once per version.

### ADR-007: Budget from transcripts
Cost is computed from each message's usage in the transcript, deduplicated by message ID, with prices for cache reads and writes. Unknown models are charged at the highest known rate (fail expensive), so a budget is never under-counted.

### ADR-008: Continuous delivery flow (opt-in)
Some orgs ship each task as its own PR to the default branch, deploy every merge to a test environment and let people test slices as they land, instead of merging task branches into a phase branch behind a gate. `cicd.deliveryFlow: continuous` (org config, free-form `cicd` block) switches the build stage to that flow: the tech lead plans P1 as a **walking skeleton** that is released through every environment to production before any feature, and later phases as **human-testable slices**; a `coordinator` keeps `delivery-board.md` (slice order, one developer lane per repo, cross-repo dependencies such as mock data until the API and client exist, API requests from the UI); a `pr-steward` reads every open run PR (checks, SonarCloud, review comments, conflicts) and routes fixes to the repo's developer. The steward runs every `cicd.prStewardIntervalHours` hours (default 6) and after each developer, tracks only the PRs agents opened, registered by the orchestrator in `pr-tracker.json`, which also holds what was last seen so a restarted session resumes and only changes are reported; it also reports PRs merged or closed since the last check, which the coordinator uses to unblock dependent lanes (API merged, then the client release, then the UI integration). Independent tasks (no unmerged dependency, disjoint files) run at the same time, also in the same repo and across slices, with the number running at once following the machine load (`budgets.parallelism`: start more below 80% CPU while memory allows, stop refilling above 90%, keep at least one; `mode: fixed` caps at `maxParallelDevelopers`); only dependent work waits for a merge. Agents never merge. The default stays the phase-branch flow. CLI state still tracks phases and gates; per-slice tracking in the CLI is a follow-up.

### ADR-009: git-guard allows all local git, guards pushes
Human decision 2026-12-06, "All local, guard pushes". `git-guard` denies only what can affect others: the shared object store and repo repair (another developer's in-flight work lives in the shared `.git`), shared-ref and history rewrites (`update-ref`, `replace`, `filter-branch`), other publish paths, credential helpers, and anything that could redirect a push (remote and config writes, `-c`, `--config-env`, `GIT_*`, existing aliases). Push checks are unchanged. Unknown subcommands are allowed unless they are an existing alias, since aliases cannot be defined during a run. Details in `docs/SECURITY.md`.
