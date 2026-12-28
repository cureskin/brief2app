# CSA-CCM: Cloud Security Alliance Cloud Controls Matrix v4

- **Id:** CSA-CCM
- **Category:** security
- **Text:** CSA CCM v4 control domains

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The CSA-CCM rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org publishes a CSA STAR entry or answers the CAIQ for this service.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- IAM-AUTHZ-01 Server-side authorisation and least privilege (IAM)
- IAM-TENANT-01 Tenant isolation (IVS [verify])
- IAM-AUTHN-01 Secure authentication and sessions (IAM)
- IAM-PRIV-01 Privileged access and access reviews (IAM)
- LOG-EVENTS-01 Security event logging (LOG)
- LOG-MONITOR-01 Monitoring and alerting (LOG)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (CEK)
- DATA-SECRETS-01 Secrets management (CEK)
- DATA-LEAK-01 Exports and leakage prevention (DSP)
- APPSEC-DESIGN-01 Threat model and secure architecture (AIS)
- APPSEC-CODE-01 Secure coding (AIS)
- APPSEC-REVIEW-01 Code review and secure delivery life cycle (AIS)
- APPSEC-DEPS-01 Dependencies and software supply chain (STA)
- APPSEC-VULN-01 Vulnerability management (TVM)
- OPS-CHANGE-01 Change management (CCC)
- OPS-BACKUP-01 Backup and recovery (BCR)
- OPS-INCIDENT-01 Incident response readiness (SEF)
- VEND-SUPPLIER-01 Third parties and processors under agreement (STA)

## Unique controls

None: every CSA-CCM duty the agents check is a common control.
