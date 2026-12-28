# PIPL: China Personal Information Protection Law

- **Id:** PIPL
- **Category:** privacy
- **Text:** PIPL articles

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The PIPL rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies to processing of personal information in China, and outside China when it serves or analyses people in China (Art.3).

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-INVENTORY-01 Records of personal data processing (Art.51 [verify])
- PRIV-NOTICE-01 Privacy notice at or before collection (Art.17)
- PRIV-LAWFUL-01 Lawful basis for each purpose (Art.13)
- PRIV-CONSENT-01 Valid, specific and recorded consent (Art.14)
- PRIV-CONSENT-02 Withdrawal of consent and opt-out (Art.15)
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (Art.6)
- PRIV-ACCURACY-01 Accuracy and correction (Art.8, Art.46)
- PRIV-RIGHTS-01 Access and portability requests (Art.45)
- PRIV-RIGHTS-02 Erasure requests (Art.47)
- PRIV-RIGHTS-03 Objection, restriction and automated decisions (Art.24)
- PRIV-REQUESTS-01 Rights requests and grievances handled on time (Art.50)
- PRIV-CHILD-01 Children: age assurance and verifiable parental consent (Art.31)
- PRIV-SENSITIVE-01 Sensitive categories of personal data (Art.28, Art.29)
- PRIV-TRANSFER-01 Cross-border transfers (Art.38, Art.39, Art.40)
- PRIV-BREACH-01 Personal data breach notification (Art.57)
- PRIV-RETENTION-01 Retention limits and deletion (Art.19, Art.47)
- PRIV-DPO-01 Privacy contact or data protection officer (Art.52)
- PRIV-DPIA-01 Privacy impact assessment for high-risk processing (Art.55, Art.56)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (Art.51)
- IAM-AUTHN-01 Secure authentication and sessions (Art.51)
- LOG-EVENTS-01 Security event logging (Art.51)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (Art.51)
- OPS-BACKUP-01 Backup and recovery (Art.51)
- VEND-SUPPLIER-01 Third parties and processors under agreement (Art.21)

## Unique controls


### PIPL-REP-01: Representative in China
- **Domain:** privacy
- **Stage:** release
- **Applies when:** personal
- **Check:** An org outside China in scope under Art.3 sets up a dedicated entity or names a representative in China.
- **Evidence:** Representative details filed and published.
- **Maps:** PIPL Art.53
