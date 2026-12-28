# NIST-CSF: NIST Cybersecurity Framework 2.0

- **Id:** NIST-CSF
- **Category:** security
- **Text:** NIST CSF 2.0 categories (GV, ID, PR, DE, RS, RC)

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The NIST-CSF rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org uses NIST CSF 2.0 as its security framework or profile.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- IAM-AUTHZ-01 Server-side authorisation and least privilege (PR.AA)
- IAM-AUTHN-01 Secure authentication and sessions (PR.AA)
- IAM-MFA-01 Multi-factor authentication (PR.AA)
- IAM-PRIV-01 Privileged access and access reviews (PR.AA)
- IAM-SOURCE-01 Access to source code and delivery pipelines (PR.PS)
- LOG-EVENTS-01 Security event logging (DE.CM)
- LOG-MONITOR-01 Monitoring and alerting (DE.CM, DE.AE)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (PR.DS)
- DATA-SECRETS-01 Secrets management (PR.DS)
- APPSEC-DESIGN-01 Threat model and secure architecture (ID.RA)
- APPSEC-REVIEW-01 Code review and secure delivery life cycle (PR.PS)
- APPSEC-DEPS-01 Dependencies and software supply chain (GV.SC)
- APPSEC-VULN-01 Vulnerability management (ID.RA)
- OPS-ASSET-01 System and data asset inventory (ID.AM)
- OPS-CHANGE-01 Change management (PR.PS)
- OPS-CONFIG-01 Secure configuration as code (PR.PS)
- OPS-BACKUP-01 Backup and recovery (PR.DS, RC.RP)
- OPS-INCIDENT-01 Incident response readiness (RS.MA, RS.CO)
- VEND-SUPPLIER-01 Third parties and processors under agreement (GV.SC)

## Unique controls

None: every NIST-CSF duty the agents check is a common control.
