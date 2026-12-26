# Artifact contracts

All paths relative to `.brief2app/runs/<run-id>/`. Schemas live in the plugin's `schemas/`.

| Artifact | File | Schema | Writer | Depends on |
|---|---|---|---|---|
| brief | artifacts/brief.json | brief.schema.json | CLI (init-run) | – |
| effective-config | effective-config.json | effective-config.schema.json | CLI (init-run) | – |
| compliance-profile | artifacts/compliance-profile.json (only when compliance frameworks are set) | compliance-profile.schema.json | orchestrator (intake questionnaire) | brief, effective-config |
| compliance-plan | artifacts/compliance-plan.json | compliance-plan.schema.json | compliance-officer | compliance-profile |
| compliance-scope | artifacts/compliance-scope.json: every control the applying frameworks need, once, with clauses, owner agent, and applicable or not applicable with the reason (required current at G1 to G4) | – (CLI-owned) | CLI (compliance scope / compliance agents) | compliance-profile, compliance-plan, control library |
| compliance agents | <project>/.claude/agents/compliance-<domain>.md, one per domain with applicable controls | agent-profile.schema.json (x-brief2app) | CLI (compliance agents) | compliance-scope |
| persona-feedback | artifacts/persona-feedback-<smb\|midmarket\|enterprise>.json | persona-feedback.schema.json | client-* | brief |
| gap-report | artifacts/gap-report.json | gap-report.schema.json | researcher, skeptic, CLI (normalize/apply) | brief |
| requirements | artifacts/requirements.json | requirements.schema.json | product-manager, CLI (gaps apply) | gap-report |
| ux-spec | artifacts/ux-spec.md (only when the brief has a UI) | – | designer-ux | requirements |
| ux-review | artifacts/ux-review.md (design mode: ux-spec and prototype), artifacts/ux-review-<T>.md (task mode: a UI task brief) | – | ux-reviewer | ux-spec |
| architecture | artifacts/architecture.json | architecture.schema.json | architect | requirements, effective-config |
| adr | artifacts/adr-NNN.json | adr.schema.json | architect | architecture |
| threat-model | artifacts/threat-model.md | – | security-reviewer | architecture |
| observability-spec | artifacts/observability-spec.md | – | observability | architecture |
| plan | artifacts/plan.json + plan.md | plan.schema.json | tech-lead, CLI (render) | requirements, architecture |
| task-result | artifacts/phase-<P>/task-result-<T>.json | task-result.schema.json | developer | plan |
| merge-report | artifacts/phase-<P>/merge-report.json | merge-report.schema.json | integrator | task-result |
| qa-report | artifacts/phase-<P>/qa-report.json | qa-report.schema.json | qa | merge-report |
| review-findings | artifacts/phase-<P>/review-findings-<reviewer>.json; ux-reviewer per UI PR: artifacts/phase-<P>/review-findings-ux-reviewer-<T>.json | review-findings.schema.json | code-reviewer, security-reviewer, observability, ux-reviewer (required at G3 when review-scope says UI files changed; empty when they did not) | merge-report |
| compliance findings | artifacts/review-findings-compliance-<domain>-requirements.json, -architecture.json (required at G2); artifacts/phase-<P>/review-findings-compliance-<domain>.json (phase review, required at G3 after review-scope), -<T>.json (PR mode) | review-findings.schema.json (`reviewer: "compliance-<domain>"`, `control`, `clauses`) | compliance-<domain> | compliance-scope |
| compliance-results | artifacts/compliance-results-<domain>.json (required at G4: one status per applicable control, none not-met) | compliance-results.schema.json | compliance-<domain> (release mode) | all G3 |
| compliance-evidence | artifacts/compliance-evidence-<framework>.md (required at G4 per applying framework, must match the results) | – | CLI (compliance evidence) | compliance-scope, compliance-results |
| review-scope | artifacts/phase-<P>/review-scope.json | – | CLI (review-scope) | – |
| phase-report | artifacts/phase-<P>/phase-report.md | – | devops-release | qa-report |
| release-record | artifacts/release-record.json | release-record.schema.json | devops-release | all G3 |
| retro | artifacts/retro.json | retro.schema.json | retro | run data |
| approvals | approvals.jsonl | approval.schema.json (per line) | CLI only (append-only) | – |
| ledger | ledger.jsonl | ledger-entry.schema.json (per line) | budget-check hook, CLI | – |
| run state | run-state.json | run-state.schema.json | CLI only | – |
| pending gate | pending-gate.json | pending-gate.schema.json | CLI (headless gates) | – |

Every subagent's final message ends with a JSON block matching `agent-result.schema.json`:
`{status: done|blocked|failed, outputs: [paths], questions?: [{id, question, options?}], summary, usage?}`.
