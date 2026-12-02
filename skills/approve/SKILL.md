---
name: approve
description: Show the pending brief2app gate for a run (plan, phase, release or PR) and record the human's decision. Use for headless runs waiting on approval, or to re-present a gate.
argument-hint: "<run-id> [--gate G1..G5] [--phase P1]"
disable-model-invocation: true
allowed-tools: Read, AskUserQuestion, Bash(B2A_DEPS_DIR="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/bin/brief2app.mjs" *)
---
# Approve a brief2app gate

`B2A` = `B2A_DEPS_DIR="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/bin/brief2app.mjs"`

1. `B2A status <run-id>`. Use `pendingGate` unless `--gate` was given.
2. `B2A gate <run-id> <G> [--phase P]`. If not ready, show the errors and stop.
3. Present the artifact exactly as `${CLAUDE_PLUGIN_ROOT}/skills/build/reference/gate-ux.md` describes for that gate, and ask *Approve / Approve with changes / Reject* with `AskUserQuestion`.
4. `B2A approve <run-id> --gate <G> [--phase P] --decision <approve|approve_with_changes|reject> [--comment "..."]`.
5. Tell the human to continue with `/brief2app:build --resume <run-id>`.

The approver recorded is `git config user.email`. Approvals are valid only while the artifact's SHA-256 matches.
