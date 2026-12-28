# CMMC: Cybersecurity Maturity Model Certification 2.0, Level 2

- **Id:** CMMC
- **Category:** security
- **Text:** CMMC Level 2 practices (NIST SP 800-171 Rev. 2)

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The CMMC rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the app stores or processes Controlled Unclassified Information for the US Department of Defense supply chain.
- Out of scope for apps without CUI.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- IAM-AUTHZ-01 Server-side authorisation and least privilege (AC.L2-3.1.1, AC.L2-3.1.5)
- IAM-AUTHN-01 Secure authentication and sessions (IA.L2-3.5.10, AC.L2-3.1.11)
- IAM-MFA-01 Multi-factor authentication (IA.L2-3.5.3)
- IAM-PRIV-01 Privileged access and access reviews (AC.L2-3.1.7)
- IAM-SOURCE-01 Access to source code and delivery pipelines (CM.L2-3.4.5)
- LOG-EVENTS-01 Security event logging (AU.L2-3.3.1, AU.L2-3.3.2)
- LOG-PROTECT-01 Log protection, retention and time synchronisation (AU.L2-3.3.7, AU.L2-3.3.8)
- LOG-MONITOR-01 Monitoring and alerting (SI.L2-3.14.6, SI.L2-3.14.7)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (SC.L2-3.13.8, SC.L2-3.13.10, SC.L2-3.13.16)
- DATA-FIPS-01 FIPS 140 validated cryptography (SC.L2-3.13.11)
- APPSEC-DESIGN-01 Threat model and secure architecture (RA.L2-3.11.1)
- APPSEC-TEST-01 Security testing (CA.L2-3.12.1 [verify])
- APPSEC-UPLOAD-01 File upload safety (SI.L2-3.14.2)
- APPSEC-VULN-01 Vulnerability management (RA.L2-3.11.2, SI.L2-3.14.1)
- OPS-ASSET-01 System and data asset inventory (CM.L2-3.4.1)
- OPS-SSP-01 System security plan and boundary (CA.L2-3.12.4)
- OPS-CHANGE-01 Change management (CM.L2-3.4.3, CM.L2-3.4.4)
- OPS-CONFIG-01 Secure configuration as code (CM.L2-3.4.1, CM.L2-3.4.2, CM.L2-3.4.6)
- OPS-BACKUP-01 Backup and recovery (MP.L2-3.8.9)
- OPS-INCIDENT-01 Incident response readiness (IR.L2-3.6.1, IR.L2-3.6.2)

## Unique controls

None: every CMMC duty the agents check is a common control.
