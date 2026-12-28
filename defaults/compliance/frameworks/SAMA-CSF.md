# SAMA-CSF: Saudi Central Bank Cyber Security Framework

- **Id:** SAMA-CSF
- **Category:** security
- **Text:** SAMA Cyber Security Framework v1.0 (2017) domains; every mapping is marked verify

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The SAMA-CSF rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org is regulated by the Saudi Central Bank (SAMA) and the app supports its services.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- IAM-AUTHZ-01 Server-side authorisation and least privilege (3.3.5 [verify])
- IAM-AUTHN-01 Secure authentication and sessions (3.3.5 [verify])
- IAM-PRIV-01 Privileged access and access reviews (3.3.5 [verify])
- LOG-EVENTS-01 Security event logging (3.3.14 [verify])
- LOG-MONITOR-01 Monitoring and alerting (3.3.14 [verify])
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (3.3.9 [verify])
- APPSEC-REQ-01 Security requirements (3.3.6 [verify])
- APPSEC-DESIGN-01 Threat model and secure architecture (3.3.6 [verify])
- APPSEC-CODE-01 Secure coding (3.3.6 [verify])
- APPSEC-VULN-01 Vulnerability management (3.3.17 [verify])
- OPS-ASSET-01 System and data asset inventory (3.3.3 [verify])
- OPS-CHANGE-01 Change management (3.3.7 [verify])
- OPS-CONFIG-01 Secure configuration as code (3.3.8 [verify])
- OPS-INCIDENT-01 Incident response readiness (3.3.15 [verify])
- VEND-SUPPLIER-01 Third parties and processors under agreement (3.4 [verify])

## Unique controls

None: every SAMA-CSF duty the agents check is a common control.
