---
name: retro
description: Run the brief2app retrospective on a finished run and, if self-improvement is on, review and open generic improvement PRs to the plugin repo. Use after a run, or to retry PR creation.
argument-hint: "<run-id>"
disable-model-invocation: true
allowed-tools: Read, Agent, AskUserQuestion, Bash(B2A_DEPS_DIR="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/bin/brief2app.mjs" *)
---
# brief2app retro and self-improvement

`B2A` = `B2A_DEPS_DIR="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/bin/brief2app.mjs"`

Mode is `selfImprove.mode` in the run's effective config (else the `selfImprove` plugin option `${user_config.selfImprove}`, default `on`).

- `off` → say so and stop.
- `local` or `on`:
  1. `B2A improve org-source <run-id>`: if it returns a `file`, pass that path to the retro agent for `scope: org` patches. Run the `brief2app:meta:retro` agent with the run directory. It reads only structured run data.
  2. `B2A improve save-local <run-id>` (saved to `~/.brief2app/retros/`).
- `on` only, for each proposal (`scope: generic` → PR to the plugin; `scope: org` → the org config where it lives: a local file is updated in place, a `github:` org config gets a PR to that repo; a managed, https or pinned org config cannot be changed, so `prepare` saves it locally and says why):
  3. `B2A improve target` shows where PRs go (org `selfImprove.target`, else `repository` in plugin.json, else the marketplace source).
  4. `B2A improve prepare <run-id> --proposal <slug>`. If it reports `savedLocally` (no GitHub credentials), print the `login` command and stop; the run does not fail.
  5. **G5:** present per `${CLAUDE_PLUGIN_ROOT}/skills/build/reference/gate-ux.md` (G5). Record with `B2A approve <run-id> --gate G5 ...`, including each kept proposal's `diffSha256` in `--data` `diffs` (open-pr rejects a diff G5 did not approve).
  6. For each approved, not-dropped proposal: `B2A improve open-pr <run-id> --proposal <slug>`. Show the PR URL, or for a local org config the updated file path. If it fails after committing (network, push or PR error), re-run the same command: it resumes from the saved commit. Remind the human that a second reviewer must approve (authors cannot approve their own PR) and that self-improvement PRs are never auto-merged.
