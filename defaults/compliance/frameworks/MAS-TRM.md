# MAS-TRM: MAS Technology Risk Management Guidelines

- **Id:** MAS-TRM
- **Category:** security
- **Text:** Monetary Authority of Singapore TRM Guidelines (January 2021) chapters; every mapping is marked verify

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The MAS-TRM rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org is a financial institution regulated by MAS and the app supports its services.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- IAM-AUTHZ-01 Server-side authorisation and least privilege (9 [verify])
- IAM-AUTHN-01 Secure authentication and sessions (9 [verify])
- IAM-MFA-01 Multi-factor authentication (9 [verify])
- IAM-PRIV-01 Privileged access and access reviews (9 [verify])
- LOG-EVENTS-01 Security event logging (12 [verify])
- LOG-MONITOR-01 Monitoring and alerting (12 [verify])
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (10 [verify])
- APPSEC-REQ-01 Security requirements (5 [verify])
- APPSEC-DESIGN-01 Threat model and secure architecture (5 [verify])
- APPSEC-CODE-01 Secure coding (6 [verify])
- APPSEC-REVIEW-01 Code review and secure delivery life cycle (6 [verify])
- APPSEC-TEST-01 Security testing (13 [verify])
- APPSEC-VULN-01 Vulnerability management (13 [verify])
- OPS-CHANGE-01 Change management (7 [verify])
- OPS-CONFIG-01 Secure configuration as code (7 [verify])
- OPS-ENV-01 Separate environments (6 [verify])
- OPS-BACKUP-01 Backup and recovery (8 [verify])
- OPS-INCIDENT-01 Incident response readiness (12 [verify])

## Unique controls

None: every MAS-TRM duty the agents check is a common control.
