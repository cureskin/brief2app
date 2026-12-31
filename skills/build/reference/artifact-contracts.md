# Artifact contracts

All paths relative to `.brief2app/runs/<run-id>/`. Schemas live in the plugin's `schemas/`.

| Artifact | File | Schema | Writer | Depends on |
|---|---|---|---|---|
| brief | artifacts/brief.json | brief.schema.json | CLI (init-run) | – |
| effective-config | effective-config.json | effective-config.schema.json | CLI (init-run) | – |
| compliance-profile | artifacts/compliance-profile.json (only when compliance frameworks are set) | compliance-profile.schema.json | orchestrator (intake questionnaire) | brief, effective-config |
| compliance-applicability | artifacts/compliance-applicability.json: per framework `applies` (true, false or undetermined) and the reason, from defaults/compliance/applicability.yaml and the profile's facts | – (CLI-owned) | CLI (compliance applicability) | compliance-profile |
| compliance-plan | artifacts/compliance-plan.json | compliance-plan.schema.json | compliance-officer | compliance-profile |
| compliance-overlay | artifacts/compliance-overlay.json: snapshot of the org's SCF overlay (`compliance.overlay`) with its ref and SHA-256 | compliance-overlay.schema.json (its `overlay`) | CLI (compliance check, scope, agents) | effective-config |
| compliance-scope | artifacts/compliance-scope.json: every control the applying frameworks need, once, with clauses, owner agent, and applicable or not applicable with the reason (required current at G1 to G4) | – (CLI-owned) | CLI (compliance scope / compliance agents) | compliance-profile, compliance-plan, control library |
| compliance agents | <project>/.claude/agents/compliance-<domain>.md, one per domain with applicable controls | agent-profile.schema.json (x-brief2app) | CLI (compliance agents) | compliance-scope |
| project-profile | artifacts/project-profile.json (existing projects: copy of the approved profile manifest; the profile itself is in `profileDir`) | project-profile.schema.json | CLI (init-run --project) | – |
| triage | artifacts/triage.md (existing projects) | – | technical-program-manager (triage mode); size recorded with `request-size` | brief, project-profile |
| impact-seed | artifacts/impact-seed.json: where the request lands before code exists | impact-seed.schema.json | impact-analyst (seed pass) | brief, project-profile |
| impact-report | artifacts/impact-report.json (existing projects; replaces discovery) | impact-report.schema.json | CLI (impact analyze), then impact-analyst (judgement), CLI (impact check) | impact-seed or a diff, project-profile |
| impact-analysis | artifacts/impact-analysis.json: the script's report, kept to check the analyst dropped nothing | impact-report.schema.json | CLI (impact analyze) | – |
| engine-report | artifacts/engine-report.json: what the code-graph engines added, confirmed and contradicted, time and cost (ADR-029); read by the retro | engine-report.schema.json | CLI (impact analyze; engines report joins the ledger) | – |
| impact-drift | artifacts/impact-drift.json: every PR or phase diff checked against the report, with the files outside it | – (CLI-owned) | CLI (impact diff, review-scope) | impact-report |
| human-prs | artifacts/human-prs.json: open human PRs in the report's repos and their overlaps with plan tasks | – (CLI-owned) | CLI (human-prs) | plan |
| persona-feedback | artifacts/persona-feedback-<smb\|midmarket\|enterprise>.json | persona-feedback.schema.json | client-* | brief |
| gap-report | artifacts/gap-report.json | gap-report.schema.json | researcher, skeptic, CLI (normalize/apply) | brief |
| requirements | artifacts/requirements.json | requirements.schema.json | product-manager, CLI (gaps apply) | gap-report |
| ux-spec | artifacts/ux-spec.md (only when the brief has a UI) | – | designer-ux | requirements |
| ux-review | artifacts/ux-review.md (design mode: ux-spec and prototype), artifacts/ux-review-<T>.md (task mode: a UI task brief) | – | ux-reviewer | ux-spec |
| architecture | artifacts/architecture.json | architecture.schema.json | architect | requirements, effective-config |
| adr | artifacts/adr-NNN.json (optional `paths`: the units it governs) | adr.schema.json | architect | architecture |
| threat-model | artifacts/threat-model.md | – | security-reviewer | architecture |
| observability-spec | artifacts/observability-spec.md | – | observability | architecture |
| plan | artifacts/plan.json + plan.md | plan.schema.json | tech-lead, CLI (render) | requirements, architecture |
| task-result | artifacts/phase-<P>/task-result-<T>.json | task-result.schema.json | developer | plan |
| merge-report | artifacts/phase-<P>/merge-report.json | merge-report.schema.json | integrator | task-result |
| qa-report | artifacts/phase-<P>/qa-report.json | qa-report.schema.json | qa | merge-report |
| review-findings | artifacts/phase-<P>/review-findings-<reviewer>.json; ux-reviewer per UI PR: artifacts/phase-<P>/review-findings-ux-reviewer-<T>.json | review-findings.schema.json | code-reviewer, security-reviewer, observability, ux-reviewer (required at G3 when review-scope says UI files changed; empty when they did not) | merge-report |
| compliance route | artifacts/phase-<P>/compliance-route.json (phase round, review-scope) and compliance-route-<T>.json (PR mode, compliance route --phase --task): `{ agents, skipped: [{ agent, reason }], reasons, scanner? }` | – (CLI-owned) | CLI | compliance-scope, compliance-plan |
| compliance findings | artifacts/review-findings-compliance-<domain>-requirements.json, -architecture.json (required at G2); artifacts/phase-<P>/review-findings-compliance-<domain>.json (phase review, required at G3 after review-scope for each domain its route did not skip), -<T>.json (PR mode, required at G3 for each domain compliance-route-<T>.json lists in agents) | review-findings.schema.json (`reviewer: "compliance-<domain>"`, `control`, `clauses`) | compliance-<domain> | compliance-scope |
| compliance-results | artifacts/compliance-results-<domain>.json (required at G4: one status per applicable control, none not-met) | compliance-results.schema.json | compliance-<domain> (release mode) | all G3 |
| compliance-evidence | artifacts/compliance-evidence-<framework>.md (required at G4 per applying framework, must match the results) | – | CLI (compliance evidence) | compliance-scope, compliance-results |
| review-scope | artifacts/phase-<P>/review-scope.json | – | CLI (review-scope) | – |
| phase-report | artifacts/phase-<P>/phase-report.md | – | devops-release | qa-report |
| release-record | artifacts/release-record.json | release-record.schema.json | devops-release | all G3 |
| retro-inputs | artifacts/retro-inputs.json: metrics from cost-report.json and engine-report.json, engine entries with trends, draft engine proposals (ADR-028) | retro-inputs.schema.json | CLI (retro inputs) | cost-report, engine-report |
| retro | artifacts/retro.json (metrics, engines stamped by `retro check`) | retro.schema.json | retro | retro-inputs, run data |
| approvals | approvals.jsonl | approval.schema.json (per line) | CLI only (append-only) | – |
| ledger | ledger.jsonl (optional `taskId`, `agentId`, `runtime` per entry) | ledger-entry.schema.json (per line) | budget-check hook, CLI | – |
| agents history | artifacts/agents-log.jsonl: `{ event: start\|stop, agentId, taskId, role, lane, phase, at }` per line, appended by `agents start` and `agents stop` | – (CLI-owned) | CLI | – |
| cost-report | artifacts/cost-report.json | cost-report.schema.json | CLI (`cost report`) | ledger, agents registry and history, pr-tracker, pr-watch-state |
| proof-records | artifacts/proof-records.json: the last verification-report published for each PR (head, mode, types, counts); the proof folder `artifacts/proof/` holds the developers' reports and screenshots (ADR-033) | proof-records.schema.json | CLI (`proof publish`) | – |
| run state | run-state.json | run-state.schema.json | CLI only | – |
| pending gate | pending-gate.json | pending-gate.schema.json | CLI (headless gates) | – |

Every subagent's final message ends with a JSON block matching `agent-result.schema.json`:
`{status: done|blocked|failed, outputs: [paths], questions?: [{id, question, options?}], summary, usage?}`.

## Project profile (existing projects, `/brief2app:onboard`)

Paths relative to the profile folder (`projects.<name>.profileDir` in the org config, else `.brief2app/projects/<name>`; usually a clone of the org knowledge repo). Onboarding state lives in `.brief2app/onboarding/<name>/` in the workspace.

| Artifact | File | Schema | Writer |
|---|---|---|---|
| repo facts | `.brief2app/onboarding/<name>/facts/<repo>.json` in the workspace (regenerable, not in the profile) | repo-facts.schema.json | CLI (onboard facts) |
| repo map | repo-map-<repo>.json (`recorded`: commit and watched digests) | repo-map.schema.json | repo-reader from the facts' seed, CLI (onboard record-repo) |
| repo rules | rules/<repo>/AGENTS.md (summary, at most 200 lines) and rules/<repo>/<name>.md with `paths` frontmatter (one per folder convention) | – (checked by onboard check) | repo-reader |
| system index | system-index.json: tools run, OpenAPI specs, operationId to client method map, the script-owned map parts | system-index.schema.json | CLI (onboard system-index) |
| system map | system-map.json (calls, contracts, data stores, queues, deployments, jobs and the dependency index are script-owned) | system-map.schema.json | CLI (onboard system-index), system-mapper (roles, flows, entry points) |
| recorded ADRs | adr/NNNN-<title>.md (MADR 4.0, frontmatter with `paths`, `source: recorded-from-code`) and adr/index.md | adr-frontmatter.schema.json | architect (recorded-decisions mode), CLI (adr index) |
| compliance profile | compliance-profile.json (when the org sets frameworks) | compliance-profile.schema.json | compliance-officer (onboarding mode) |
| compliance controls | compliance-controls.json: applicable controls of the org's frameworks, to schedule once | – (CLI-owned) | CLI (onboard compliance) |
| project config | project-config.yaml (optional) | project-config.schema.json | human |
| scripts, learned rules | scripts/**, learned-rules.md | – | orchestrator, retro |
| manifest | project-profile.json: every file's SHA-256, every repo's commit (the G0 artifact) | project-profile.schema.json | CLI (onboard gate) |
| G0 approvals | approvals.jsonl | approval.schema.json (`gate: G0`) | CLI only |
| developer agents | <workspace>/.claude/agents/<repo>-developer.md (regenerated, not committed) | agent-profile.schema.json | CLI (onboard agents) |
