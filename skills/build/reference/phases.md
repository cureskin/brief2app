# Steps

`R` = `.brief2app/runs/<run-id>`. Agents get paths, the run directory, and the specific instruction below. Use the `Agent` tool with `subagent_type` set to the plugin-scoped name `brief2app:<folder>:<role>`. If the run's effective config sets `agents.models.<role>` (in `R/effective-config.json`), pass it as the Agent `model`; otherwise omit `model` so the profile's own model applies:

| Role | subagent_type |
|---|---|
| product-manager, architect, tech-lead, coordinator | `brief2app:leadership:<role>` |
| client-smb, client-midmarket, client-enterprise | `brief2app:customers:<role>` |
| researcher, skeptic | `brief2app:research:<role>` |
| designer-ux, developer, integrator, qa, devops-release, observability, pr-steward | `brief2app:delivery:<role>` |
| code-reviewer, security-reviewer | `brief2app:review:<role>` |
| retro | `brief2app:meta:retro` |

Custom roles from org/project/user profile directories use the name Claude Code lists for them (`B2A profiles list` shows where each came from).

## intake (done by `init-run`)
Writes `R/artifacts/brief.json` and `R/effective-config.json`. Exit check: brief schema valid; conflicts listed.

## discovery
Run the `gap-discovery` workflow with args `{runDir: R, checklists: [<plugin>/defaults/nfr-checklist.md, ...org checklists]}`. Org checklists: `extensions.checklists` from `effective-config.json` (fetch it with `B2A profiles list` first so it is cached).
If workflows are unavailable, run the same agents yourself: `client-smb`, `client-midmarket`, `client-enterprise` in parallel (one message, three `Agent` calls), then `researcher`, then `skeptic`.
Then: `B2A gaps normalize <run-id>` (dedupe, rank, cap at `discovery.maxItems` only if the org set one, label evidence-less items `unverified`, never promote to `must`).
Record: `persona-feedback-*` and `gap-report` artifacts (`--depends-on brief`).
Exit check: every gap item has `source` and `confidence` (schema-enforced).

## requirements
Run `product-manager`, and in parallel `designer-ux` when the app needs a user interface. Decide from what the brief asks for, not only its words: an "application" where people sign up, view, manage, track, approve or configure things needs screens even if the brief never says "UI". Skip `designer-ux` and `ux-spec.md` only when no person uses the product through screens: a backend service, worker, API, library or CLI, or a brief that says "no UI". When unsure, run it. State the decision and the reason in the G1 summary, so the human can correct it. Inputs: brief, gap-report, persona feedback, effective-config. Outputs: `requirements.json` (`--schema requirements.schema.json --depends-on gap-report`), and `ux-spec.md` when there is a UI.

## gate:G1 — scope
See `gate-ux.md` G1. Includes item-by-item gap acceptance via `B2A gaps apply`.

## architecture
When the app has a UI, run `designer-ux` in the same message as `architect` to build a **clickable prototype** of the core flows (`R/artifacts/prototype/`, static HTML with demo data and a role switcher), and publish it where the human can click through it. While the architect works, the human reviews the prototype in rounds: record each change request as a requirement or UX-spec change (Edit only the affected parts, no new G1), apply it to every page that shows the same thing, and republish. Split large rework across fresh `designer-ux` agents by page group rather than one long session. When the human approves the prototype, write `R/artifacts/prototype/REVIEW.md` (date, approver, the rounds of changes) before `plan`, so the tech lead adds `T0` and no build task starts without it.
Run `architect`, then in one message `security-reviewer` in *architecture mode* (threat model) and `observability` in *spec mode*. Outputs: `architecture.json` (`--schema architecture.schema.json --depends-on requirements,effective-config`), `adr-*.json`, `threat-model.md`, `observability-spec.md` (`--depends-on architecture`).
Policy check: every `stack` entry whose key is in `config.locked` must match the effective config value; every dependency licence must not be on `licensing.denylist`. If either fails, send the architect the violations and re-run (max 2 times), then block.

## plan
Run `tech-lead`. Then `B2A plan check <run-id>`; send errors back to the tech lead (max 2 retries). Then `B2A plan render <run-id>` (writes `plan.md` with the cost forecast and records `plan`).

## gate:G2 — full plan
See `gate-ux.md` G2. Nothing is built before this approval.

## build:<P>
1. `B2A plan batches <run-id> <P>` → batches of task ids that can run in parallel (deps satisfied, disjoint `filesOwned`, capped by `maxParallelDevelopers`).
2. Batches run **one after another**. For each batch, launch one `developer` per task **in a single message** (parallel). Each prompt: run id, task id, phase id, the task's server port (`B2A port <run-id> <task-id>`), the **absolute** run directory (`<project>/.brief2app/runs/<run-id>`) and artifact paths, the task's `filesOwned`, the **start branch** (`b2a/<run-id>/phase-<P>` once it exists; before that, the previous phase's accepted branch `b2a/<run-id>/phase-<P-1>`, or the default branch for the first phase), and whether the project has a git remote. Developers run in worktrees and branch `b2a/<run-id>/<task-id>` from the start branch.
3. After each batch: `integrator` with that batch's task ids in dependency order and the same start branch, merging into `b2a/<run-id>/phase-<P>` (created from the start branch on first use). For each failure in `merge-report.json`, re-invoke the owning developer with the error (max 3 attempts per task); then re-run the integrator. After 3 failed attempts, block for the human. Only start the next batch once every prerequisite of its tasks is merged, so dependent tasks branch from a phase branch that already contains their prerequisites.
4. Run the `parallel-review` workflow with `{runDir: R, phase: P, base: <pre-phase base>, branch: b2a/<run-id>/phase-<P>}`. The **pre-phase base** is the branch this phase started from: the previous phase's accepted branch `b2a/<run-id>/phase-<P-1>`, or the default branch for the first phase. It is never `phase-<P>` itself, which would diff the branch against itself and hide every change. It runs `qa` first (QA commits any tests it adds), then `code-reviewer`, `security-reviewer` and `observability` (review mode) in parallel on that revision. Without workflows, do the same yourself: `qa`, then the three reviewers in one message.
5. Blocking findings or failed QA → send them to developers as new fix tasks on the phase branch, then re-run step 4 (so reviews always cover the final revision, including QA's edits). Max 3 rounds, then block.
Exit check: `qa-report.json` passed, no blocking findings.

## build:<P> in the continuous delivery flow (`cicd.deliveryFlow: continuous`)
Use this instead of the phase-branch steps above when the effective config sets `cicd.deliveryFlow: continuous` (org decides; default is the phase-branch flow). Work goes to each repo's default branch as one PR per task, deploys to the test environment on every merge, and the human tests slices as they land.

1. **Coordinator first.** Run `coordinator` with plan, architecture and requirements. It writes `R/artifacts/delivery-board.md`: the stage, the slice order, one lane per repo, dependencies and API requests. Re-run it whenever a slice is accepted, a lane finishes, a developer reports a cross-repo need, or the PR steward lists something "for the coordinator".
2. **Walking skeleton (P1 in this flow).** The first slice is the smallest app that goes through the real pipeline in every repo: build, image, deploy to test and on to production, health endpoints, the UI shell on mock data, the client package released. The tech lead plans it as P1; the human releases it to production step by step (deploy templates, DNS, secrets, webhooks), and the coordinator records each manual step on the board. No feature slice starts before the human confirms production. Before the first deploy, `devops-release` builds the release artifacts locally and runs the server and every pre-deploy job (for example a database index job) against CI-like services with every required config key, so missing files, ignored build output or config keys show up once, not one deploy at a time.
3. **Per-repo developer profiles.** Before the first developer starts, write one profile per repo lane to the project's `.claude/agents/<repo>-developer.md` (skip if it exists and is current): the plugin's `developer` profile body, preceded by a "Your repo" section with the repo and default branch, its local path, the stack, the reference repos the org config names for that stack, the repo's check commands (from its package.json or equivalent), the CI aggregate check, the stack's `agentDocs` and `codingStandard` rules (nested CLAUDE.md per folder, no code comments, helper style), and the run directory; frontmatter `name: <repo>-developer`, a description naming the repo and stack (quote it), and the `x-brief2app` block of `developer` with `role: <repo>-developer`. Run `B2A profiles validate`. If the session's agent list does not show the new types yet, ask the human to reload agents (`/agents`) once. Every brief2app role runs as its own agent type (the per-repo developers, `coordinator`, `pr-steward`, `designer-ux`, `tech-lead`, reviewers); never as a general-purpose agent.
4. **Lanes.** For every task the board lists as startable now, launch one `<repo>-developer` (one message, in parallel). How many run at once follows the machine load (`budgets.parallelism`, default `adaptive`): before starting developers, and whenever one returns, run `B2A parallelism <run-id> --running <developers running now>` and follow its `action`:
   - `start`: start up to `canStart` more (CPU below `scaleUpBelowCpuPct`, default 80%, and enough free memory);
   - `hold`: start none now;
   - `noRefill`: CPU is above `scaleDownAboveCpuPct` (default 90%); do not start a developer when one finishes;
   - `stopNewest`: CPU stayed above that mark for `sustainedHighMinutes` (default 5); stop the most recently started developer (its worktree and branch stay; restart it first when the action is `start` again).
   It never goes below `minDevelopers` (default 1). With `mode: fixed`, the cap is `budgets.maxParallelDevelopers`. Several developers may work in the same repo when the coordinator marked their tasks independent (no unmerged dependency, no overlapping files); each uses its own worktree and branch. Developers hand off as soon as their PR is open: they never watch CI or reviews, the `pr-steward` does. When a developer returns with `R/artifacts/handoffs/<task-id>.json`: (1) run `pr-steward` at once; it takes the PR into the tracker with its developer and acknowledges it (`watchAckAt` in the hand-off file); (2) run `coordinator` with the acknowledged hand-off; it records that the PR is with the steward and names that lane's next task; (3) start that task at once, without waiting for the PR to merge or its CI to finish. When the steward reports a merge or close, the coordinator updates the board. A developer that returns `blocked` because it waits for another task's merge is re-invoked (rebase and open the PR) when the steward reports that merge. Each prompt: run id, task id, the repo, the absolute run directory, the task's server port, "branch from the latest default branch, open one PR to it, do not wait for other lanes". Get the port with `B2A port <run-id> <task-id> [--avoid <project default ports>]` before you launch the developer, and pass the same port when you re-invoke it; run `B2A port <run-id> <task-id> --release` when the steward reports the task's PR merged or closed. Lanes marked `idle` get no developer. The UI lane uses mock data until the coordinator says the API feature is merged and the client released; then its next task is the integration.
5. **PR steward: CI phase, then exponential backoff.** Each tracked PR is in one of two watch phases, kept as `watchPhase` in `R/artifacts/pr-tracker.json`:
   - **`ci`**: from the moment the steward takes the PR over, and again after every new push, the PR is watched continuously until every check on its head commit has completed. Do this with a cheap background shell, not an agent. Every 2 minutes it reads the PR's check runs with `gh pr view <n> --repo <owner/repo> --json statusCheckRollup`, using literal repo names. It exits as soon as one watched PR has no pending check left, or when a PR is merged or closed. Then run `pr-steward` once. It routes failed checks, SonarCloud findings and review comments to the developer. A PR that needs no action moves to `backoff`. Restart the watcher for the PRs still in `ci`.
   - **`backoff`**: CI is complete and nothing is actionable. Now only merges, closes and new reviews or comments can change things, and human reviewers may be away. So check these PRs on an exponential backoff: the first check 10 minutes later, then the wait doubles after every check that finds nothing new (10, 20, 40, 80, 160, 320 minutes), capped at `cicd.prStewardIntervalHours` hours (default 6). A check that finds any change (a merge or close, a comment or review), and every developer start, resets the wait to 10 minutes. A new push moves the PR back to `ci`.
   Schedule each backoff check as a one-shot job with the session scheduler: `CronCreate` with `recurring: false`, avoiding minutes :00 and :30, or `/loop` if that is what the session offers. Each check schedules the next one. Keep the current interval, the last and next check time and the job id in `R/artifacts/steward-schedule.json`, so a resumed session continues the same backoff. Also run `pr-steward` after each developer returns (hand-off intake puts the PR in `ci`). It tracks only the PRs agents opened, from `R/artifacts/pr-tracker.json`:
   - **Register every agent PR.** When a developer returns with a PR (new or the same PR after fixes), add or keep its entry in `R/artifacts/pr-tracker.json` (`url`, `repo`, `lane`, `taskId`, `branch`, `openedAt`, `state: "open"`) before anything else. The human's own PRs and other PRs in the repo are never added.
   - **Resume.** On `--resume`, or when a session restarts, read the tracker first: if any entry is `open` or not yet `reported`, run `pr-steward` once at once and restart the CI watcher for PRs in `ci` and re-create the backoff schedule from `steward-schedule.json` (reset to 10 minutes). The tracker, `pr-status.md` and the board are the whole state; nothing is kept only in the conversation.
   For each item in `R/artifacts/pr-status.md`:
   - **Stale agents and processes**: the developer owns cleaning up after itself (developer profile); the steward is the second line. On a first listing, re-invoke that developer with the listed processes and "stop every background shell, monitor and process you started, then return" (send it with `SendMessage` to its agent id; it needs no `fixing` flag). Act yourself only when a task is marked "second reminder", or the developer cannot be reached or did not return: `TaskStop` its agent if the session still shows it running or waiting on a shell, then stop the listed processes of that task's worktree, `nx daemon --stop` in the worktree for an Nx daemon, otherwise `kill <pid>` (never `kill -9` first, never a process outside the run's `/.worktrees/`), and re-check with `ps`. A stopped developer can still be re-invoked with its transcript when its PR needs fixes.
   - **For the developers**: re-invoke that repo's developer with the PR, the failing check or the review comment ids, and "fix on the same branch, reply to each comment" (a comment on a merged PR becomes a follow-up task on a new branch). Before you re-invoke it, set the PR's `fixing` in the tracker (`{ "since": <now>, "items": [...] }`); when the developer returns, record its new `headSha` and set `fixing` back to `null`. The steward never lists a PR as ready while `fixing` is set.
   - **Merged before its fixes**: re-invoke the developer for a follow-up PR from the default branch with the open items, and tell the human which merged PR it repairs.
   - **Merged since the last check** and **Closed without merge**: run the coordinator, which updates the board and unblocks the dependent lanes (for example the API merge lets the client be released and the UI integrate), then start the lanes that now have a task.
   - **Ready for the human to merge**: tell the human exactly this list, plus **Waiting for approval**; agents never merge. Name the PRs under **Do not merge yet** as such, so the human does not merge a PR whose fixes are still coming.
   - **Agent PR not tracked**: register it from the task's hand-off (or from the branch name and the task it belongs to) before anything else.
   - **For the coordinator**: send to the coordinator.
   Stop the schedule when the tracker has no `open` or unreported entry and no lane has a task; start it again with the next lane.
6. **Slices.** When every task of a slice is merged and deployed to test, tell the human what to try (from the board) and ask them to accept the slice or send changes. Accepted slices and the human's comments go to the coordinator, which plans the next slice. Changes become tasks in the owning lanes.
7. **Phase exit.** A phase (as planned) is done when all its slices are accepted. Run the `parallel-review` workflow on the default branch range the phase changed only if the org asks for a phase review; per-PR review by CI, reviewers and the human is the default in this flow.

## demo:<P>
Run `devops-release` in demo mode → `R/artifacts/phase-<P>/phase-report.md` (preview env or local run instructions, exit criteria with evidence).

## gate:G3:<P> — phase acceptance
See `gate-ux.md` G3. Then continue with the next phase, whose start branch is this accepted `b2a/<run-id>/phase-<P>`, so phase P+1 builds on phase P's accepted work. A phase is never started before the previous one is accepted.

## release
Only after every phase is accepted. Run `devops-release` in release mode → `release-record.json`, changelog, tag prepared. Do not deploy to production.

## gate:G4 — production release
See `gate-ux.md` G4. After approval, tell the human which CI workflow deploys and how to trigger it. Agents never hold production credentials.

## retro (only if selfImprove.mode is local or on)
First `B2A improve org-source <run-id>` (gives the retro agent the current org config, if one can be updated). Run `retro` → `retro.json`. Then `B2A improve save-local <run-id>` (always). If mode is `on`, for each proposal: `B2A improve prepare <run-id> --proposal <slug>`. A **generic** proposal clones the plugin, applies the patch, runs tests and `claude plugin validate --strict`, and runs pre-checks. An **org** proposal applies its patch to the org config and validates it: a local org config file is updated in place after G5, a `github:` org config gets a PR to that repo.

## gate:G5 — developer reviews the PR (mode `on` only)
See `gate-ux.md` G5. Then, per approved proposal: `B2A improve open-pr <run-id> --proposal <slug>` (opens the PR, or writes the local org config file).
