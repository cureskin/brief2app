---
name: status
description: Show a brief2app run's stage, pending gate, cost so far versus budget, and failed steps. Use when the user asks how a brief2app run is going.
argument-hint: "[run-id]"
allowed-tools: Read, Bash(B2A_DEPS_DIR="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/bin/brief2app.mjs" *)
---
# brief2app status

Run `B2A_DEPS_DIR="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/bin/brief2app.mjs" status $ARGUMENTS` and summarise in a few lines:

- run id, stage, status (and `blockedReason`), current phase
- pending gate and how to approve it (`/brief2app:approve <run-id>`)
- cost: total USD vs run budget, current phase vs phase budget, top roles by spend
- failed steps with their last error and attempt count
- whether `.brief2app/STOP` exists (the kill switch)

With no active run, list the runs found.
