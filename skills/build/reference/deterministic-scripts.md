# Deterministic run scripts

`R` = `.brief2app/runs/<run-id>`. Every task that repeats during a run becomes a deterministic, no-LLM script under `R/scripts/`. Each cycle runs these scripts first, and the orchestrator reads only their compact output. The LLM is used only for items a script flags as needing judgement. In a live run, PR checks and stall checks that were done by reading GitHub and transcripts with the model cost most of the orchestrator's tokens. The same checks as scripts cost none.

The plugin ships only application-independent commands (`brief2app watch-prs`, `brief2app agents-health`, `parallelism`, `port`). Scripts that depend on the application belong to the run and are written by the orchestrator. Such scripts depend on its repos, CI check names, review bots and their comment formats, merge rules and merge order, ports and agent ids.

## When and how

1. **Write them at build start**, after G2 and before the first developer. Base them on `R/effective-config.json` (repos, `cicd` block, ignored checks, review bots) and the application's requirements and plan (repos, lanes, dependencies). Write literal values into each script: repo names, check names, the bot logins and the comment markers they post. Do not read them from the environment at run time.
2. **Keep improving them during the build.** When a cycle needs an LLM read for something a script could decide, change the script and stop doing that read. Examples are a new bot comment format, a check that should be ignored, or a reply the matcher missed. Note each change in `R/human-notes.md`.
3. **Each cycle:** run the scripts, read their output, and act on it. Merge the PR digest's `NEXT_MERGE`. Send `ROUTE` items as templated fix rounds. Stop flagged agents. Start what capacity allows. Read PR bodies, comments or logs with the model only when a flagged item needs judgement, for example the text of a finding for a fix round.
4. **Send generic findings back to the plugin.** When a script encodes something every application needs, open a plugin PR on `improve/<date>-<topic>`, the way `R/human-notes.md` items tagged `plugin` already go back. Examples are a rule, a matcher or a guard gap. Application details stay in the run.

## Contract for every script

- **GET-only.** It reads GitHub with `gh` GET calls (`gh pr view`, `gh api --method GET`, `gh run view`), git with read-only commands (`git merge-tree`, `git rev-parse`), and local files. It writes only its own state files under `R/artifacts/`. It never comments, pushes, merges or edits. Actions stay with the orchestrator, one command at a time, where the guard sees them. `git-guard` does not see calls made inside a script.
- **Literal repo names.** Repos are written into the script, never built from input text.
- **stderr dropped.** Run `gh` with stderr ignored (`stdio: ['ignore', 'pipe', 'ignore']`, or `2>/dev/null`). gh prints hints there, such as the `gh event listen` preview notice, that would otherwise reach the model.
- **One line per item.** Every output line starts with a fixed verdict or kind word, then the item key and a short reason. No prose, no JSON dumps unless the consumer is another script.
- **Exits 0** when it ran. A non-zero exit means the script itself failed. The orchestrator then notes it, falls back to the CLI command or one manual read, and fixes the script.
- **Documented at the top.** A header comment states the purpose, the inputs (files, options), the output lines and the verdict words, so a fresh session can use it without reading the code.

## Script kinds

- **PR digest.** One line per open tracked PR with a verdict:
  - `MERGE` when all of these hold: approved by a human on the head commit, `MERGEABLE`, every check completed green (minus the org's ignored checks), no open bot finding, no unanswered review thread, every dependency in the merge-order file merged, not a draft.
  - `ROUTE` with the owner agent: a failed check, a conflict once its dependencies are merged, an open finding or an unanswered thread.
  - `WAIT` with the reason: a fix round is running (tracker `fixing`), checks are running, approval is missing, dependencies are open, or mergeability is unknown.

  It ends with `NEXT_MERGE`, at most one PR per repo, in merge order. A bot finding counts as answered when a run comment or thread reply has an answer word (`Fixed in`, `Not changed`, `Moved to`) and either the finding's title verbatim or every code token of the title (camelCase, snake_case, dotted names, numbers of 3+ digits). A bot thread whose finding is answered elsewhere counts as answered. Developers quote titles verbatim for this reason.
- **Actionable watcher wrapper.** Runs `brief2app watch-prs` and re-runs the digest when it exits. It wakes the orchestrator only when the digest changed (verdict, head or reason), not when a count of running checks moves. `watch-prs` itself already exits only on actionable transitions.
- **Agent health.** Stuck, polling or background agents from the session transcripts. `brief2app agents-health <run-id>` is the generic version, and a run script only adds application-specific filters, for example which agent types to watch.
- **Merge-order and dependency file.** `R/artifacts/merge-order.json`: `{ "selfLogin": "<the run's GitHub login>", "order": ["<owner/repo>#<n>", ...], "prs": { "<owner/repo>#<n>": { "dependsOn": ["<owner/repo>#<n>", ...], "agent": "<agent id>", "hold": "<reason>" } } }`. The orchestrator updates it when a PR is registered or the board's dependencies change; the digest reads it.
- **Capacity check.** Wraps `brief2app parallelism <run-id> --running <n>` with the run's count of running developers and fix rounds, and prints how many slots are free. It counts work on open PRs before new tasks, and prints the disk warning.
- **Worktree and disk cleanup.** For each task whose PR merged or closed, prints the `git worktree remove <path>` command (never `--force`) and the reason it is safe. It keeps any worktree that another worktree's `node_modules` link chain points into, following every hop with `readlink`. The orchestrator runs the printed commands.
- **Conflict pre-check.** For each open PR, `git merge-tree --write-tree origin/<default> origin/<branch>` (read-only) after every merge to the default branch, and one line per PR that would conflict, with the files. Conflicts are routed before GitHub recomputes mergeability.
- **Fix-round message templates.** Filled from the digest's `ROUTE` lines. A filled message holds the PR, head, mode, and each item with its id, file:line and title verbatim, plus the expected reply. It also holds the fixed instructions: merge the default branch first, run the affected checks in the foreground, push once, and answer each item with its quoted title followed by `Fixed in <sha>` / `Not changed: <reason>` / `Moved to <task>`.
- **Hand-off recorder.** When a developer returns, records the new `headSha` in `R/artifacts/pr-tracker.json` and sets `fixing` to `null`. Before a fix round, it sets `fixing` with the items, so the tracker never depends on the model remembering it.

## Worked examples from a live run

These are descriptions, not plugin code. Write the run's own versions from its config.

- **`pr-digest.mjs`** reads `pr-tracker.json` and `merge-order.json`. For each open PR it makes one `gh pr view --json state,headRefOid,mergeable,reviewDecision,isDraft,statusCheckRollup,comments` call and one paginated GET of the review comments, with stderr ignored. It separates pending from failed checks (`CheckRun` not `COMPLETED`, `StatusContext` `PENDING`/`EXPECTED`) and skips the ignored check names. It takes SonarCloud's open findings from the `<summary>` entries without a check mark in the latest "Code Review" comment. It groups review comments into threads by `in_reply_to_id` and matches answers as described above. It then prints `MERGE`/`ROUTE`/`WAIT`/`CLOSED` lines sorted by verdict and merge order, and a `NEXT_MERGE` line with one PR per repo.
- **`watch-actionable.sh`** runs `watch-prs` in a loop and re-runs the digest after each exit. It compares the digest with the last one saved in `R/artifacts/`, ignoring "checks running n/m" counts. It prints `CHANGED` with the new lines only when a verdict, head or reason changed, and `TIMEOUT` with the digest after the interval.
- **`agents-health.sh`** looks at each subagent transcript changed in the last 6 hours. For each, it prints the agent id, minutes since its last write, the count of polling-loop commands and of background runs in its last 200 KB, and flags agents idle for 30 minutes without a final message. The plugin's `agents-health` command now does this from the full transcript, including background shells that never completed.
