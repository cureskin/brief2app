# Gate UX

Always run `B2A gate <run-id> <G> [--phase P]` first. At every gate also show the spend so far by stage or phase (`B2A budget status`, `byPhase`) against the forecast. Present concisely; link file paths rather than pasting whole files. Then ask with `AskUserQuestion` (header ≤ 12 chars), options **Approve**, **Approve with changes**, **Reject** (the human can type details via "Other"). Record with `B2A approve`. For *Approve with changes* and *Reject*, pass the human's words as `--comment`.

## G1 — scope
Show:
1. App summary (from `requirements.json`), requirement counts by priority.
2. Config conflicts from `effective-config.json` (locked keys the brief tried to override).
3. Gap items: `B2A gaps list <run-id>`. Group by `recommendedPriority`; show `source`, `confidence`, `skepticVerdict`, `verification` (mark `unverified`/`assumption` clearly; persona items are opinions).
4. Third-party integrations: for each, the requirements that only an expensive delivery option covers (from the PM's separate requirements, for example direct messages or interactive cards that need a full chat app rather than an incoming webhook), so the human can scope or defer them before any design work.
5. With compliance frameworks: the `complianceExcluded` list from the gate output, in one short table (control, domain, reason). Officer exclusions (`confirm: true`) come first: ask the human to confirm each, and send a rejected one back to the officer (remove the exclusion, re-run `compliance agents`). Then the `complianceInferred` facts: a wrong one goes back as a profile correction, then `compliance agents`.
Ask item-by-item acceptance first: one `AskUserQuestion` with `multiSelect: true` per group of up to 4 items ("Which of these gap items should be in scope?"), or let the human list ids. Then `B2A gaps apply <run-id> --accept GAP-001,... --reject GAP-004,...`. Requirements from rejected items are removed. If the human wants an accepted item to be `must`, send that to the PM as an *approve with changes* edit.
Then ask the G1 decision. The CLI refuses G1 if a gap-derived requirement is `must` without human acceptance.

## G2 — full plan
Existing projects: show first the `requestSize` (the human may override it; see phases.md "Existing projects"), the `flowsAtRisk` from the gate output as one short list (id, name, risk, why), the `reposTouched`, and every `humanPrOverlaps` entry (task, PR, author, files). When `combinedScope` is true there was no G1: also show the requirements summary and counts as G1 does (no gap items), because this one approval covers scope and plan.
Show `artifacts/plan.md` sections in order: summary and scope; stack table with origin (org config / project config / architect proposal) — when there is no org config, say plainly that the architect proposed the stack and approval will save it to `.brief2app/project-config.yaml`; phases (MVP first) with goal, requirement ids, deliverables, exit criteria, preview env; task breakdown; risks, assumptions, open questions; **cost forecast per phase vs budget**. Then, for every ADR with `options` (each third-party integration), a table: option, requirement ids covered and not covered, the human's setup and running cost (accounts, cloud projects, admin-console steps, keys, what repeats per environment), limits, and the recommendation. Ask the human to pick one per integration (one `AskUserQuestion` per integration, the options as choices) before the G2 decision; a pick other than the recommendation is an *Approve with changes* for the architect and tech lead. When the run has a compliance plan, show a compliance table: per framework whether it applies and why, its applicable and not applicable control counts (from `compliance-scope.json`), the domain agents, the compliance NFRs, the `complianceExcluded` list again (officer exclusions to confirm first), the architecture-mode findings by severity (blocking ones are already fixed: the gate refuses them), the processors and regions the agents flagged, and the plan's open questions for the human (vendor contracts, legal grounds). Say that the agents check engineering controls, not law. Ask the G2 decision. Approval is required before any code.

## G3 — phase acceptance (per phase)
Show `phase-report.md`: what was built, exit criteria with QA evidence, coverage, review findings (counts by severity), preview link or run instructions, cost of the phase. Ask.

## G4 — production release
Show `release-record.json`: tag, changelog, environment, and the CI workflow that will deploy. With a compliance plan, link each `compliance-evidence-<framework>.md` and list its risk-accepted controls first with the human's decision, then the counts of met and not applicable; these files go to the human's audit file. State that agents do not deploy to production. Ask.

## G5 — self-improvement PR review
For each prepared proposal (`artifacts/improve-<slug>.json` + `.diff`): show title, body, where it goes (the plugin repo, the org config repo, or for `kind: org-local` the local org config file that will be overwritten; fork if pushing from a fork), the full diff, check results, and pre-checks. For org proposals, call out any change to `locked`, `security` or `licensing`:
- **Secrets** found → hard block: the CLI will refuse; offer only *Edit* or *Cancel*.
- **Org data** hits → list each highlighted match as a warning.
- **Sensitive paths** (hooks, .github, CODEOWNERS, org-config schema, new tools/permissions) → flag prominently.
Options: **Create PR**, **Edit**, **Drop some changes**, **Cancel**. Nothing leaves the machine before *Create PR*.
Record: `B2A approve <run-id> --gate G5 --decision approve --data '{"dropped":["slug",...],"diffs":{"<slug>":"<diffSha256>",...}}'` (or `reject` for Cancel). `diffs` lists every kept proposal with the `diffSha256` copied from its `improve-<slug>.json`: the approval covers exactly that diff, and `improve open-pr` refuses any other. *Edit* → change the patch with the developer, re-run `B2A improve prepare`, and present again (a new diff needs a new G5 decision). If `open-pr` fails part-way (push or PR creation), re-run it: it resumes from the saved commit without a new G5.
