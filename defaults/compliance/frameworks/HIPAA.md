# HIPAA: US HIPAA Privacy, Security and Breach Notification Rules

- **Id:** HIPAA
- **Category:** sector
- **Text:** 45 CFR Part 164 sections

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The HIPAA rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org is a covered entity or business associate and the app creates, receives, keeps or sends protected health information.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-NOTICE-01 Privacy notice at or before collection (164.520)
- PRIV-CONSENT-01 Valid, specific and recorded consent (164.508)
- PRIV-CONSENT-02 Withdrawal of consent and opt-out (164.508(b)(5))
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (164.502(b))
- PRIV-ACCURACY-01 Accuracy and correction (164.526)
- PRIV-RIGHTS-01 Access and portability requests (164.524)
- PRIV-REQUESTS-01 Rights requests and grievances handled on time (164.530(d))
- PRIV-BREACH-01 Personal data breach notification (164.404, 164.408, 164.410)
- PRIV-DISCLOSURE-01 Records of disclosures to third parties (164.528)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (164.308(a)(4), 164.312(a)(1))
- IAM-AUTHN-01 Secure authentication and sessions (164.312(d), 164.312(a)(2)(iii))
- IAM-PRIV-01 Privileged access and access reviews (164.308(a)(3), 164.308(a)(4))
- LOG-EVENTS-01 Security event logging (164.312(b))
- LOG-MONITOR-01 Monitoring and alerting (164.308(a)(1)(ii)(D), 164.308(a)(5)(ii)(C))
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (164.312(a)(2)(iv), 164.312(e)(2)(ii))
- APPSEC-DESIGN-01 Threat model and secure architecture (164.308(a)(1)(ii)(A))
- APPSEC-TEST-01 Security testing (164.308(a)(8) [verify])
- APPSEC-UPLOAD-01 File upload safety (164.308(a)(5)(ii)(B))
- OPS-BACKUP-01 Backup and recovery (164.308(a)(7)(ii)(A), 164.308(a)(7)(ii)(B))
- OPS-INCIDENT-01 Incident response readiness (164.308(a)(6))
- VEND-SUPPLIER-01 Third parties and processors under agreement (164.308(b)(1), 164.314(a))

## Unique controls


### HIPAA-INTEGRITY-01: Integrity of ePHI
- **Domain:** sector
- **Stage:** build
- **Applies when:** sensitive
- **Check:** Protected health information cannot be altered or destroyed improperly: changes are authorised, versioned or audit-logged, and integrity is checked on transfer.
- **Evidence:** Audit trail of ePHI changes, integrity checks, tests.
- **Maps:** HIPAA 164.312(c)(1)

### HIPAA-DOCS-01: Documentation retention
- **Domain:** sector
- **Stage:** release
- **Applies when:** always
- **Check:** Security policies, risk analyses and the records the rules require are kept for six years.
- **Evidence:** Document store and its retention setting.
- **Maps:** HIPAA 164.316(b)(2)(i)
