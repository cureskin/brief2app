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
Some orgs ship each task as its own PR to the default branch, deploy every merge to a test environment and let people test slices as they land, instead of merging task branches into a phase branch behind a gate. `cicd.deliveryFlow: continuous` (org config, free-form `cicd` block) switches the build stage to that flow: the tech lead plans P1 as a **walking skeleton** that is released through every environment to production before any feature, and later phases as **human-testable slices**; a `technical-program-manager (formerly coordinator)` keeps `delivery-board.md` (slice order, one developer lane per repo, cross-repo dependencies such as mock data until the API and client exist, API requests from the UI); a `delivery-manager` (formerly also a separate `pr-steward`) reads every open run PR (checks, SonarCloud, review comments, conflicts) and routes fixes to the repo's developer. The PR check runs every `cicd.prStewardIntervalHours` hours (default 6) and after each developer, tracks only the PRs agents opened, registered by the orchestrator in `pr-tracker.json`, which also holds what was last seen so a restarted session resumes and only changes are reported; it also reports PRs merged or closed since the last check, which the coordinator uses to unblock dependent lanes (API merged, then the client release, then the UI integration). Independent tasks (no unmerged dependency, disjoint files) run at the same time, also in the same repo and across slices, with the number running at once following the machine load (`budgets.parallelism`: start more below 80% CPU while memory allows, stop refilling above 90%, keep at least one; `mode: fixed` caps at `maxParallelDevelopers`); only dependent work waits for a merge. Agents never merge. The default stays the phase-branch flow. CLI state still tracks phases and gates; per-slice tracking in the CLI is a follow-up.

### ADR-009: No-LLM PR watcher in the continuous flow
The orchestrator used to wake on a CI watcher and a 10-to-360-minute backoff only to learn that nothing had changed, and each wake re-read its whole cached context: a third of a run's cost. `brief2app watch-prs <run-id>` now does the waiting as plain code: it polls the tracked PRs with GET-only `gh` calls every 2 minutes, keeps fingerprints (state, head, mergeability, every check's status and conclusion, latest reviews, newest comment ids) in `pr-watch-state.json`, and exits only when one changes, when CI never started on a head, when nothing is tracked, or after `cicd.prStewardIntervalHours`. The orchestrator runs it as one background command and runs the PR check and the delivery manager only on its exit or on a developer return. The scheduler stays as a long fallback heartbeat in case the watcher dies. No check is dropped: the same PR check runs on every real change, sooner than the backoff did. It is the plugin's own poller; agents still never write wait loops.

### ADR-010: One delivery-manager run per cycle (pr-steward folded in)
The `pr-steward` and the `delivery-manager` were both sonnet agents that ran back to back on every cycle and read the same tracker, hand-offs and board. The delivery manager now does both jobs in one run: Part A is the steward's full PR check (hand-off intake with `watchAckAt`, untracked agent PRs, check runs and SonarCloud annotations, "every reporter reported on this head", merged and closed PRs including "merged before its fixes", the strict ready rule with approval on the head commit, `watchPhase`, tracker updates, stale agents and processes) written to `pr-status.md` with the same sections; Part B writes `delivery-status.md` as before. No rule was dropped; only the duplicated reading and hand-over are gone. `pr-steward` is deprecated: its profile stays for one release so runs whose orchestrator still calls it keep working, and will be removed in a later release. Hand-offs acknowledged with `watchedBy: "pr-steward"` stay valid.

### ADR-011: Short plan tasks in the continuous flow
In the continuous flow the TPM writes each task's full brief when the task becomes startable, yet the tech lead also wrote the full task text into `plan.json` titles (about 400 characters on average, up to 1,850, in a live run), which cost output tokens twice. With `cicd.deliveryFlow: continuous`, a plan task now carries only its schema fields and a title of the form `<repo>: <what it delivers> [<requirement ids>] - done when <one or two lines>`; the TPM writes the brief from it. The schema is unchanged and G2 still shows every slice, its order, scope, exit criteria and risks, and per task its repo, ownership, dependencies, size and acceptance. The phase-branch flow is unchanged. Planning stays on the same model.

### ADR-013: Local checks run the affected set; CI runs the full suites
Human decision 2026-12-06. Developers no longer run every lint and test suite locally before a push. They run, in CI's order from a clean generated state: code generation, the whole-project cheap checks (type-check, contract lint when touched), lint on changed files, tests related to the changed and affected code (runner selection such as `jest --findRelatedTests`, `vitest related`, `nx affected`, plus the e2e specs of the changed flows; the whole suite when shared code changed), and the build when build inputs changed. GitHub Actions runs the full suites on every push. When CI fails, the developer reproduces it locally and adds that job's area to the local set for every later push on the same PR, so a failure costs at most one CI round. The PR body names which local checks ran.

### ADR-012: git-guard allows all local git, guards pushes
Human decision 2026-12-06, "All local, guard pushes". `git-guard` denies only what can affect others: the shared object store and repo repair (another developer's in-flight work lives in the shared `.git`), shared-ref and history rewrites (`update-ref`, `replace`, `filter-branch`), other publish paths, credential helpers, and anything that could redirect a push (remote and config writes, `-c`, `--config-env`, `GIT_*`, existing aliases). Push checks are unchanged. Unknown subcommands are allowed unless they are an existing alias, since aliases cannot be defined during a run. Details in `docs/SECURITY.md`.
