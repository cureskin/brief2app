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
  1. **Measure first** (ADR-028), in this order:
     - `B2A cost report <run-id>` (writes `artifacts/cost-report.json`);
     - `B2A engines report <run-id>` (joins the ledger into the run's `engine-report.json`). If the run has no engine report, it fails: tell the human that the engine report is missing (engines are required, ADR-030, so this points at an install or onboarding problem) and continue; the retro records `engines: []` with "engine report missing";
     - `B2A retro inputs <run-id>` (writes `artifacts/retro-inputs.json`: the metrics, the engine entries with trends, and draft engine proposals).
  2. `B2A improve org-source <run-id>`: if it returns a `file`, pass that path to the retro agent for `scope: org` patches. Run the `brief2app:meta:retro` agent with the run directory. It reads only structured run data, `retro-inputs.json` first.
  3. `B2A retro check <run-id>`: stamps the measured metrics and engines into `retro.json` and checks that every cited metric matches the inputs. If it fails, send the errors back to the retro agent once and run the check again; if it still fails, show the errors and stop.
  4. `B2A improve save-local <run-id>` (saved to `~/.brief2app/retros/`; the next retro of the same org reads its metrics as `previous`).
- `on` only, for each proposal (`scope: generic` → PR to the plugin; `scope: org` → the org config where it lives: a local file is updated in place, a `github:` org config gets a PR to that repo; a managed, https or pinned org config cannot be changed, so `prepare` saves it locally and says why):
  5. `B2A improve target` shows where PRs go (org `selfImprove.target`, else `repository` in plugin.json, else the marketplace source).
  6. `B2A improve prepare <run-id> --proposal <slug>`. If it reports `savedLocally` (no GitHub credentials), print the `login` command and stop; the run does not fail.
  7. **G5:** present per `${CLAUDE_PLUGIN_ROOT}/skills/build/reference/gate-ux.md` (G5), with each proposal's cited metrics and expected change, and `unmeasured` proposals flagged. Record with `B2A approve <run-id> --gate G5 ...`, including each kept proposal's `diffSha256` in `--data` `diffs` (open-pr rejects a diff G5 did not approve).
  8. For each approved, not-dropped proposal: `B2A improve open-pr <run-id> --proposal <slug>`. Show the PR URL, or for a local org config the updated file path. Every PR it opens carries the `brief2app` label (ADR-039); the command creates the label on the target when it is missing and fails with the exact `gh label create` command when it may not (never an unlabelled PR); `droppedLabels` in its result names any other label that could not be applied. If it fails after committing (network, push or PR error), re-run the same command: it resumes from the saved commit. Remind the human that a second reviewer must approve (authors cannot approve their own PR) and that self-improvement PRs are never auto-merged.
