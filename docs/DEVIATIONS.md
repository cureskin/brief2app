# Deviations from the spec

Each item is a place where the implementation differs from `plan.pdf`, and why. Re-verify against current Claude Code docs when upgrading.

| Area | Spec | Implemented | Why |
|---|---|---|---|
| Engine floor | (unspecified) | `engines.claude-code >= 2.1.323` | Lowest version with every plugin feature used: userConfig options, plugin data dir, `plugin tag` |
| userConfig | bare keys | `type`, `title`, `options` per key | Required by `claude plugin validate --strict` |
| Plugin dependencies | `npm install` in plugin root | SessionStart `install-deps` into `CLAUDE_PLUGIN_DATA`; `B2A_DEPS_DIR` resolution | Plugin cache is replaced on update / may be read-only |
| Agent names | `brief2app:<role>` | `brief2app:<folder>:<role>` (e.g. `brief2app:leadership:architect`) | Claude Code namespaces subfolder agents by folder; hooks use the last segment as the role |
| G5 bound to diff | (unspecified) | `improve prepare` records `diffSha256`; the G5 decision's `data.diffs[<slug>]` must equal the sha256 of the diff `open-pr` would publish | `approvals.jsonl` hashes only `retro.json`; `data` is the existing free-form field, so no schema change |
| git-guard allowlist | clone…worktree | adds read-only `show`, `rev-parse`, `ls-files` | Integrator and reviewers need them; none can write |
| git-guard review-fix additions | – | `git mv`, `git ls-tree`, `gh pr checks`, `gh run view/list --repo <workspace repo>` | Review fixes move files (tests beside the source) and agents must read a red CI job to fix it without a human relaying logs; all are local or read-only |
| git-guard rm | – | `git rm` (any options) | A refactor that removes files had to use plain `rm` plus `git add`; `git rm` is the same local change in one step and never touches a remote |
| git-guard stash | – | `git stash` (push, save, pop, apply, list, show); `drop`, `clear` and `branch` stay denied | Developers set a fix aside to prove a new test fails without it, then restore it; without stash they copied files around the guard. Stash is local to the repo and nothing it allows deletes saved work |
| git-guard read-only additions | – | `git remote` (list, `-v`, `get-url`, `show`), `gh repo view`, `gh pr list` | Agents need to see which repo a worktree pushes to and whether a task PR already exists; `git remote add/set-url/remove/rename` stay denied |
| git-guard `pull` | – | allowlist: `git pull --ff-only [-q\|-v] [<remote> [<branch>...]]` with plain names only; any other option (incl. abbreviations and attached values), `+`/`src:dst` refspecs, path remotes, `--` and `git -c` are denied | Bots push commits (lockfile updates) to open task branches; a fast-forward cannot rewrite history, and fetch + merge were already allowed |
| git-guard comment replies | – | `gh api` POST only to `repos/<workspace repo>/pulls/<n>/comments/<id>/replies` or `repos/<workspace repo>/issues/<n>/comments`, with exactly one `-f body=...` field (plus `-X POST`, `--jq`, `--silent`); `-F`, `--input`, headers, `--hostname`, other endpoints and other methods stay denied | The orchestrator must answer review comments on task PRs; a comment is visible and reversible, unlike reviews, merges or edits |
| git-guard worktree push | – | a push from `git -C <path>` where `<path>` does not exist yet but an earlier `git -C <repo> worktree add <path>` in the same command creates it uses `<repo>`'s remotes; a path that already exists keeps its own remotes | Agents create a worktree and push in one command; the push path cannot be inspected before it exists |
| Run lock | PID | Claude session id + heartbeat, 2h stale, `--force-unlock` | CLI is short-lived; PID lock broke `--resume` |
| Managed agents path | "managed settings" | `<managed dir>/.claude/agents` | Mirrors Claude Code's managed layout |
| Release tagging | `claude plugin tag` creates tag | release-please creates `brief2app--v<ver>`; `claude plugin tag --dry-run` verifies format + manifest agreement | Avoid two tools racing to tag |
| Stable / canary channels (M6) | two marketplace channels | **Deferred.** Pin a release tag `brief2app--vX.Y.Z` instead | Needs a second branch/marketplace; add when there are users on both |
| E2E smoke | auto-approval from fixture | `test/e2e/smoke.sh` approves every pending gate (accepts all undecided gaps) | Same intent; fixture = "approve all" |
| Node matrix | (unspecified) | 22 / 24 / 26 | Current LTS lines + current |
| Eval / E2E runs | PRs and nightly in CI | No eval suite; E2E is local only, via the logged-in claude CLI (`npm run e2e`) | No Anthropic key stored in GitHub; maintainers run before merging prompt or agent changes and before releases |
