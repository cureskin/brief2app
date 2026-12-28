# HITRUST: HITRUST CSF

- **Id:** HITRUST
- **Category:** sector
- **Text:** HITRUST CSF control references; every mapping is marked verify against the CSF version the org assesses

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The HITRUST rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org holds or pursues a HITRUST assessment (e1, i1 or r2) whose scope covers this app.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- IAM-AUTHZ-01 Server-side authorisation and least privilege (01.c [verify])
- IAM-AUTHN-01 Secure authentication and sessions (01.d [verify])
- IAM-MFA-01 Multi-factor authentication (01.j [verify])
- IAM-PRIV-01 Privileged access and access reviews (01.e [verify])
- IAM-SOURCE-01 Access to source code and delivery pipelines (10.j [verify])
- LOG-EVENTS-01 Security event logging (09.aa [verify])
- LOG-PROTECT-01 Log protection, retention and time synchronisation (09.ac [verify])
- LOG-MONITOR-01 Monitoring and alerting (09.ab [verify])
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (10.f [verify])
- APPSEC-REQ-01 Security requirements (10.a [verify])
- APPSEC-DESIGN-01 Threat model and secure architecture (03.b [verify])
- APPSEC-CODE-01 Secure coding (10.b [verify])
- APPSEC-VULN-01 Vulnerability management (10.m [verify])
- OPS-ASSET-01 System and data asset inventory (07.a [verify])
- OPS-CHANGE-01 Change management (10.k [verify])
- OPS-CONFIG-01 Secure configuration as code (10.h [verify])
- OPS-ENV-01 Separate environments (09.d [verify])
- OPS-BACKUP-01 Backup and recovery (09.l [verify])
- OPS-INCIDENT-01 Incident response readiness (11.a [verify])
- VEND-SUPPLIER-01 Third parties and processors under agreement (05.k [verify])

## Unique controls

None: every HITRUST duty the agents check is a common control.
