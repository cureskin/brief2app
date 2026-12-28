# CIS-Controls: CIS Critical Security Controls v8.1

- **Id:** CIS-Controls
- **Category:** security
- **Text:** CIS Controls v8.1 controls and safeguards

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The CIS-Controls rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org adopts the CIS Controls (any implementation group); the agents check the safeguards that apply to building and running the app.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-RETENTION-01 Retention limits and deletion (3.4, 3.5)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (6.8)
- IAM-AUTHN-01 Secure authentication and sessions (5.2)
- IAM-MFA-01 Multi-factor authentication (6.3, 6.5)
- IAM-PRIV-01 Privileged access and access reviews (5.3, 5.4, 6.1, 6.2)
- LOG-EVENTS-01 Security event logging (8.2, 8.5)
- LOG-PROTECT-01 Log protection, retention and time synchronisation (8.4, 8.10)
- LOG-MONITOR-01 Monitoring and alerting (8.11)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (3.10, 3.11)
- DATA-LEAK-01 Exports and leakage prevention (3.3 [verify])
- APPSEC-DESIGN-01 Threat model and secure architecture (16.10, 16.14)
- APPSEC-CODE-01 Secure coding (16.12)
- APPSEC-REVIEW-01 Code review and secure delivery life cycle (16.1, 16.12)
- APPSEC-TEST-01 Security testing (16.13, 18)
- APPSEC-UPLOAD-01 File upload safety (10)
- APPSEC-DEPS-01 Dependencies and software supply chain (16.4, 16.5)
- APPSEC-VULN-01 Vulnerability management (7.1, 7.4, 7.5)
- OPS-ASSET-01 System and data asset inventory (1, 2, 3.2)
- OPS-CONFIG-01 Secure configuration as code (4.1, 16.7)
- OPS-ENV-01 Separate environments (16.8)
- OPS-BACKUP-01 Backup and recovery (11.2, 11.3, 11.5)
- OPS-INCIDENT-01 Incident response readiness (17)
- VEND-SUPPLIER-01 Third parties and processors under agreement (15.1, 15.4)

## Unique controls

None: every CIS-Controls duty the agents check is a common control.
