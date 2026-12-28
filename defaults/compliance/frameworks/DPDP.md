# DPDP: India Digital Personal Data Protection Act, 2023 and DPDP Rules, 2025

- **Id:** DPDP
- **Category:** privacy
- **Text:** Sections of the Act (sN); "Rules rN" are the DPDP Rules, 2025, which phase obligations in over time

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The DPDP rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the app processes digital personal data in India, or outside India in connection with offering goods or services to people in India (s3).
- Internal tools with employee data are in scope, usually on the legitimate use for employment (s7(i)) instead of consent.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-NOTICE-01 Privacy notice at or before collection (s5)
- PRIV-LAWFUL-01 Lawful basis for each purpose (s4, s7)
- PRIV-CONSENT-01 Valid, specific and recorded consent (s6(1)-(3))
- PRIV-CONSENT-02 Withdrawal of consent and opt-out (s6(4)-(6))
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (s6(1))
- PRIV-ACCURACY-01 Accuracy and correction (s8(3), s12)
- PRIV-RIGHTS-01 Access and portability requests (s11)
- PRIV-RIGHTS-02 Erasure requests (s12)
- PRIV-REQUESTS-01 Rights requests and grievances handled on time (s8(10), s13)
- PRIV-CHILD-01 Children: age assurance and verifiable parental consent (s9(1))
- PRIV-CHILD-02 Children: no tracking or targeted advertising (s9(3))
- PRIV-TRANSFER-01 Cross-border transfers (s16)
- PRIV-BREACH-01 Personal data breach notification (s8(6))
- PRIV-RETENTION-01 Retention limits and deletion (s8(7))
- PRIV-DPO-01 Privacy contact or data protection officer (s8(9))
- IAM-AUTHZ-01 Server-side authorisation and least privilege (s8(5))
- IAM-AUTHN-01 Secure authentication and sessions (s8(5))
- LOG-EVENTS-01 Security event logging (s8(5))
- LOG-PROTECT-01 Log protection, retention and time synchronisation (Rules r6 [verify])
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (s8(5))
- OPS-BACKUP-01 Backup and recovery (s8(5))
- VEND-SUPPLIER-01 Third parties and processors under agreement (s8(2))

## Unique controls


### DPDP-NOMINATE-01: Nomination
- **Domain:** privacy
- **Stage:** requirements
- **Applies when:** personal and external
- **Check:** A person can nominate someone to exercise their rights in case of death or incapacity, or the plan records how the org handles it outside the app.
- **Evidence:** Nomination screen or the documented process.
- **Maps:** DPDP s14

### DPDP-SDF-01: Significant Data Fiduciary duties
- **Domain:** privacy
- **Stage:** requirements, release
- **Applies when:** personal
- **Check:** If the org is notified as a Significant Data Fiduciary: a DPO based in India, an independent data auditor, and periodic impact assessments and audits that cover this app. Ask the human; exclude with their answer otherwise.
- **Evidence:** The human's answer on SDF status, DPIA reference for this app.
- **Maps:** DPDP s10
