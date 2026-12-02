---
name: discover
description: Run only brief2app requirement-gap discovery on a brief (personas, competitor scan, NFR checklist, skeptic) and show the gap report. Use when the user wants to find what a brief is missing without planning or building.
argument-hint: "<brief.md> [--org-config <ref>]"
disable-model-invocation: true
allowed-tools: Read, Agent, AskUserQuestion, Bash(B2A_DEPS_DIR="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/bin/brief2app.mjs" *)
---
# brief2app discovery only

`B2A` = `B2A_DEPS_DIR="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/bin/brief2app.mjs"`

1. `B2A init-run --brief <file> [--org-config <ref>] --user-org-config '${user_config.orgConfigPath}'` → `runId`.
2. `B2A step <run-id> discovery running`, then follow the **discovery** step in `${CLAUDE_PLUGIN_ROOT}/skills/build/reference/phases.md`.
3. `B2A gaps normalize <run-id>`, `B2A step <run-id> discovery done`.
4. Show `B2A gaps list <run-id>` grouped by recommended priority, with source, confidence, skeptic verdict and verification. Persona items are opinions; `unverified`/`assumption` items have no evidence.
5. Tell the human they can continue to requirements and planning with `/brief2app:build --resume <run-id>`. Otherwise `B2A finish <run-id> --session "${CLAUDE_SESSION_ID}"`.
