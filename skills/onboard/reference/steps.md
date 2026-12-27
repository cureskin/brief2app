# Onboarding steps

`P` = the profile folder (`profileDir` from `B2A onboard status <name>`), `W` = the workspace folder (repos side by side). The org config is in `W/.brief2app/onboarding/<name>/effective-config.json`.

## repos (step 1, done by `onboard init`)
The project and its repos; the org config is loaded. Missing repos fail the step with their names: ask the human to clone them side by side, then `B2A onboard init --project <name> --recheck`.

## read-repos (step 2)
First `B2A onboard snapshot <name> [--fetch]`: it pins each repo's default-branch commit (origin first) and returns per repo the `path` the readers inspect: the user's checkout when it is clean and at that commit, else a detached worktree under the onboarding folder (the checkout stays as the user left it). Run one `brief2app:research:repo-reader` per repo **in one message** (parallel), or only the repos in `refresh` on a refresh. Each prompt: the snapshot `path` of the repo, the project name, `P`, the effective config path. Each writes `P/repo-map-<repo>.json`: stack, conventions (per folder where the repo mixes formats, with the one preferred for new files), org-config gaps, commands, affected-test selectors, CI check names, ports, `CLAUDE.md` files, deploy notes, test baseline (known local failures, slow suites) and flaky tests. Then for each repo `B2A onboard record-repo <name> <repo>`: it validates the map, checks the snapshot is still at its commit with no local changes, and records that commit (the one the readers inspected) and the digests of the watched files (package.json scripts, CI workflows, `CLAUDE.md` files), which later decide staleness. Send validation errors back to that reader (max 2 retries).

## system-map (step 3)
Run `brief2app:research:system-mapper` with the snapshot paths of `B2A onboard status <name>` (`snapshots`), the repo names and `P` (on a refresh, also the repos that changed). It writes `P/system-map.json`: which repo calls which, contracts (OpenAPI, generated clients and their release flow), data stores with readers and writers, queues, deployments, config and jobs, a dependency index of shared units, and a flow map (main user flows and the code paths and tests they pass through). Then `B2A onboard check <name> --step system-map`: it checks the repo maps and the system map only, not files later steps write (the compliance profile comes in step 5; the full check runs at G0). Send its errors back to the mapper (max 2 retries).

## decisions (step 4)
Run `brief2app:leadership:architect` in recorded-decisions mode with `P` (system map, repo maps): ADRs only for load-bearing decisions found in code (authentication, data ownership, the contract and its release flow) as `P/adr-NNN.json`, `status: accepted`, `source: recorded-from-code`. A refresh keeps the ADRs unless a changed repo touches one; mark the step `skipped` when nothing changed.

## compliance (step 5)
Only when the org config sets `compliance.frameworks` (else mark `skipped`). The org's frameworks apply by default: never ask the human whether one applies. Run `brief2app:review:compliance-officer` in onboarding mode with `P` and the repos: it reads the app facts from the code (personal data, payments, auth, uploads, AI, third parties) into `P/compliance-profile.json`, each inferred fact with the file that shows it. Ask the human to confirm or correct the inferred facts (up to 4 per `AskUserQuestion`), apply corrections to the file, then `B2A onboard compliance <name>`: it writes `P/compliance-controls.json`, the applicable controls of every org framework for the human to schedule once. Only new changes are checked in later runs; the per-domain `compliance-<domain>` agents are generated per run from this profile (`B2A compliance agents <run>`).

## agents (step 6)
`B2A onboard agents <name>` writes one `<repo>-developer` profile per repo to `W/.claude/agents/` from the repo maps and the plugin's developer profile: the repo, stack, commands, affected-test selectors, CI checks, test baseline, and the conventions with their precedence (folder, then repo, then org; the org config always for policy). A hand-written profile of the same name is kept. Then `B2A profiles validate`; if the session does not list the new agent types, ask the human to reload agents (`/agents`) once. The impact analyst is a plugin agent (`brief2app:research:impact-analyst`); nothing to generate. Write project-specific recurring scripts (only steps no generic plugin command covers, following `${CLAUDE_PLUGIN_ROOT}/skills/build/reference/deterministic-scripts.md`) under `P/scripts/`, and start `P/learned-rules.md` (rules from human decisions; empty at first).

## smoke (step 7)
Per repo (or per refreshed repo), launch its `<repo>-developer` (one message, in parallel) with a smoke brief: create a worktree on branch `b2a/onboard-smoke/<repo>` from the default branch, install, run the affected checks on a no-op change (for example a whitespace-only edit reverted before commit, or an empty commit), then `git push --dry-run origin b2a/onboard-smoke/<repo>` (a real push only when the org allows agent branches; never a PR), remove the worktree and the local branch, and return what worked and what was denied (permissions, missing tools, secrets, ports). Record each with `B2A onboard smoke <name> <repo> --status passed|failed --detail "<one line>"`. A failure does not block G0, but G0 lists it so permission and tool gaps show before real work. The step is never `skipped`: every repo needs an attempt and a recorded result (the CLI refuses `smoke skipped`, and G0 refuses a repo without a result). When the org forbids agent branches entirely, use `--dry-run` only and say so.

## gate:G0
`B2A onboard gate <name>` writes `P/project-profile.json` (every profile file with its SHA-256, every repo with its recorded commit and watched digests) and returns the diff against the last approved profile. Show, briefly:
1. Repos with their recorded commit and stack; repos that failed the smoke task with the reason.
2. Per repo the conventions found, mixed-format folders and the format preferred for new files; the org-config gaps (count and the main ones), stated as refactor tasks the human may schedule, never side effects of requests.
3. The system map in numbers (repos, contracts, data stores, queues) and the flow map (flow ids and names).
4. Recorded ADRs (titles).
5. With compliance: the applying frameworks and the applicable control count, with the agents that will review changes.
6. On a refresh or second round: `diff` (files added, removed, changed; repos moved).
Ask *Approve / Approve with changes / Reject*. *Approve with changes*: ask which steps to re-run and pass them with `--steps`.
