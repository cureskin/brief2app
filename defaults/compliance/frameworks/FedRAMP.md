# FedRAMP: FedRAMP (US federal cloud authorisation)

- **Id:** FedRAMP
- **Category:** security
- **Text:** NIST SP 800-53 Rev. 5 controls in the FedRAMP baseline the org targets (usually Moderate)

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The FedRAMP rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the app is, or will be, offered to US federal agencies under a FedRAMP authorisation.
- Out of scope for apps with no federal customers.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- IAM-AUTHZ-01 Server-side authorisation and least privilege (AC-3, AC-6)
- IAM-AUTHN-01 Secure authentication and sessions (IA-2, IA-5, AC-12)
- IAM-MFA-01 Multi-factor authentication (IA-2(1), IA-2(2))
- IAM-PRIV-01 Privileged access and access reviews (AC-2, AC-6(5))
- IAM-SOURCE-01 Access to source code and delivery pipelines (CM-5)
- LOG-EVENTS-01 Security event logging (AU-2, AU-3, AU-12)
- LOG-PROTECT-01 Log protection, retention and time synchronisation (AU-8, AU-9, AU-11)
- LOG-MONITOR-01 Monitoring and alerting (SI-4, AU-6)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (SC-8, SC-12, SC-13, SC-28)
- DATA-FIPS-01 FIPS 140 validated cryptography (SC-13)
- DATA-SECRETS-01 Secrets management (IA-5)
- APPSEC-REQ-01 Security requirements (SA-4)
- APPSEC-DESIGN-01 Threat model and secure architecture (SA-8)
- APPSEC-CODE-01 Secure coding (SI-10, SI-11)
- APPSEC-REVIEW-01 Code review and secure delivery life cycle (SA-3, SA-11)
- APPSEC-TEST-01 Security testing (SA-11, CA-8)
- APPSEC-UPLOAD-01 File upload safety (SI-3)
- APPSEC-DEPS-01 Dependencies and software supply chain (SR-3)
- APPSEC-VULN-01 Vulnerability management (RA-5, SI-2)
- OPS-ASSET-01 System and data asset inventory (CM-8)
- OPS-SSP-01 System security plan and boundary (PL-2)
- OPS-CHANGE-01 Change management (CM-3, CM-4)
- OPS-CONFIG-01 Secure configuration as code (CM-2, CM-6, CM-7)
- OPS-BACKUP-01 Backup and recovery (CP-9, CP-10)
- OPS-INCIDENT-01 Incident response readiness (IR-4, IR-6, IR-8)
- VEND-SUPPLIER-01 Third parties and processors under agreement (SA-9)

## Unique controls


### FEDRAMP-CONMON-01: Continuous monitoring deliverables
- **Domain:** ops
- **Stage:** release
- **Applies when:** always
- **Check:** Monthly vulnerability scans, the POA&M and significant change requests are produced for the authorising agency.
- **Evidence:** Scan reports, POA&M entries, significant change records.
- **Maps:** FedRAMP CA-7 (FedRAMP Continuous Monitoring)
