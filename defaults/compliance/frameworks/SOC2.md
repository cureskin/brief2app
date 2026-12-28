# SOC2: SOC 2 (AICPA Trust Services Criteria)

- **Id:** SOC2
- **Category:** security
- **Text:** AICPA Trust Services Criteria 2017 (revised points of focus 2022): CC, A, C, PI and P series

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The SOC2 rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org gives customers a SOC 2 report that covers this app.
- Security (CC) criteria always; Availability (A), Confidentiality (C), Processing Integrity (PI) and Privacy (P) criteria only when they are in the report's scope: exclude the rest with that reason.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-NOTICE-01 Privacy notice at or before collection (P1.1)
- PRIV-CONSENT-01 Valid, specific and recorded consent (P2.1)
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (P3.1, P4.1)
- PRIV-ACCURACY-01 Accuracy and correction (P5.2, P7.1)
- PRIV-RIGHTS-01 Access and portability requests (P5.1)
- PRIV-REQUESTS-01 Rights requests and grievances handled on time (P8.1)
- PRIV-BREACH-01 Personal data breach notification (P6.6 [verify])
- PRIV-RETENTION-01 Retention limits and deletion (P4.2, P4.3, C1.2)
- PRIV-DISCLOSURE-01 Records of disclosures to third parties (P6.2, P6.7 [verify])
- IAM-AUTHZ-01 Server-side authorisation and least privilege (CC6.1, CC6.3)
- IAM-TENANT-01 Tenant isolation (CC6.1)
- IAM-AUTHN-01 Secure authentication and sessions (CC6.1)
- IAM-MFA-01 Multi-factor authentication (CC6.1)
- IAM-PRIV-01 Privileged access and access reviews (CC6.2, CC6.3)
- IAM-SIGNUP-01 Public sign-up abuse protection (CC6.2 [verify])
- IAM-SOURCE-01 Access to source code and delivery pipelines (CC6.1)
- LOG-EVENTS-01 Security event logging (CC7.2)
- LOG-MONITOR-01 Monitoring and alerting (CC7.2, CC7.3)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (CC6.1, CC6.7)
- DATA-SECRETS-01 Secrets management (CC6.1)
- DATA-LEAK-01 Exports and leakage prevention (CC6.7)
- APPSEC-DESIGN-01 Threat model and secure architecture (CC3.2)
- APPSEC-REVIEW-01 Code review and secure delivery life cycle (CC8.1)
- APPSEC-WEB-01 Web and API hardening (CC6.6)
- APPSEC-UPLOAD-01 File upload safety (CC6.8)
- APPSEC-BILLING-01 Billing and payment integrity (PI1.3 [verify])
- APPSEC-VULN-01 Vulnerability management (CC7.1)
- OPS-CHANGE-01 Change management (CC8.1)
- OPS-CONFIG-01 Secure configuration as code (CC7.1)
- OPS-BACKUP-01 Backup and recovery (A1.2, A1.3)
- OPS-INCIDENT-01 Incident response readiness (CC7.3, CC7.4, CC7.5)
- VEND-SUPPLIER-01 Third parties and processors under agreement (CC9.2, P6.4 [verify])

## Unique controls

None: every SOC2 duty the agents check is a common control.
