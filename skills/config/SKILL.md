---
name: config
description: Initialise, validate or show the effective brief2app org config with provenance (which layer set each key). Use when setting up org standards or debugging config resolution.
argument-hint: "init | validate [file | --org-config <ref>] | show [--org-config <ref>] | migrate <file>"
disable-model-invocation: true
allowed-tools: Read, Bash(B2A_DEPS_DIR="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/bin/brief2app.mjs" *)
---
# brief2app config

`B2A` = `B2A_DEPS_DIR="${CLAUDE_PLUGIN_DATA}" node "${CLAUDE_PLUGIN_ROOT}/bin/brief2app.mjs"`

Arguments: `$ARGUMENTS`

- `init` → `B2A config init` copies the example to `.brief2app/org-config.yaml`. Tell the human to edit it, never to put secrets in it, and to run `validate`.
- `validate [file]` → `B2A config validate [file] --user-org-config '${user_config.orgConfigPath}'`. Show errors verbatim. `file` must be a local path; for a remote ref (`github:...`, `https://...`) use `B2A config validate --org-config <ref>` instead (resolves and validates the whole chain).
- `show` → `B2A config show [--org-config <ref>] --user-org-config '${user_config.orgConfigPath}'`. Present: the sources in resolution order (flag, `BRIEF2APP_ORG_CONFIG`, plugin option, the org config remembered for the workspace from an earlier `--org-config`, `.brief2app/org-config.yaml`, managed settings dir, built-in defaults), the `extends` chain, warnings (e.g. using a cached copy), locked keys, conflicts, and a table of leaf keys with the layer that set each (`provenance`).
- `migrate <file>` → `B2A config migrate <file>`.
