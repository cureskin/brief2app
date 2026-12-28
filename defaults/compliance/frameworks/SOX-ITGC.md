# SOX-ITGC: Sarbanes-Oxley IT general controls

- **Id:** SOX-ITGC
- **Category:** security
- **Text:** SOX section 404 IT general control areas (access to programs and data, program change, program development, computer operations)

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The SOX-ITGC rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the app supports financial reporting of a company subject to SOX (it feeds or computes figures in the financial statements).

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- IAM-AUTHZ-01 Server-side authorisation and least privilege (Access to programs and data)
- IAM-PRIV-01 Privileged access and access reviews (Access to programs and data)
- IAM-SOURCE-01 Access to source code and delivery pipelines (Program change)
- APPSEC-REVIEW-01 Code review and secure delivery life cycle (Program development)
- OPS-CHANGE-01 Change management (Program change)
- OPS-ENV-01 Separate environments (Program change)

## Unique controls


### SOX-OPS-01: Computer operations: jobs and interfaces
- **Domain:** ops
- **Stage:** build, release
- **Applies when:** always
- **Check:** Scheduled jobs and data interfaces that feed financial figures are monitored for failure and completeness, and failures are resolved and recorded.
- **Evidence:** Job monitoring alerts, reconciliation reports, incident records.
- **Maps:** SOX-ITGC Computer operations
