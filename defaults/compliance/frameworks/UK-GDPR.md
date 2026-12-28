# UK-GDPR: UK GDPR and Data Protection Act 2018

- **Id:** UK-GDPR
- **Category:** privacy
- **Text:** UK GDPR articles, as amended (including by the Data (Use and Access) Act 2025)

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The UK-GDPR rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org is established in the UK, or offers goods or services to, or monitors, people in the UK.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-INVENTORY-01 Records of personal data processing (Art.30)
- PRIV-NOTICE-01 Privacy notice at or before collection (Art.13, Art.14)
- PRIV-LAWFUL-01 Lawful basis for each purpose (Art.6)
- PRIV-CONSENT-01 Valid, specific and recorded consent (Art.7)
- PRIV-CONSENT-02 Withdrawal of consent and opt-out (Art.7(3))
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (Art.5(1)(b), Art.5(1)(c), Art.25)
- PRIV-ACCURACY-01 Accuracy and correction (Art.5(1)(d), Art.16)
- PRIV-RIGHTS-01 Access and portability requests (Art.15, Art.20)
- PRIV-RIGHTS-02 Erasure requests (Art.17)
- PRIV-RIGHTS-03 Objection, restriction and automated decisions (Art.18, Art.21, Art.22 [verify])
- PRIV-REQUESTS-01 Rights requests and grievances handled on time (Art.12)
- PRIV-CHILD-01 Children: age assurance and verifiable parental consent (Art.8)
- PRIV-SENSITIVE-01 Sensitive categories of personal data (Art.9)
- PRIV-TRANSFER-01 Cross-border transfers (Art.44, Art.46)
- PRIV-BREACH-01 Personal data breach notification (Art.33, Art.34)
- PRIV-RETENTION-01 Retention limits and deletion (Art.5(1)(e))
- PRIV-DPO-01 Privacy contact or data protection officer (Art.37)
- PRIV-DPIA-01 Privacy impact assessment for high-risk processing (Art.35)
- PRIV-MARKETING-01 Direct marketing consent and opt-out (Art.21(2))
- IAM-AUTHZ-01 Server-side authorisation and least privilege (Art.32)
- IAM-AUTHN-01 Secure authentication and sessions (Art.32)
- LOG-EVENTS-01 Security event logging (Art.32)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (Art.32)
- DATA-MASK-01 Masking and non-production data (Art.25, Art.32(1)(a))
- APPSEC-TEST-01 Security testing (Art.32(1)(d))
- OPS-BACKUP-01 Backup and recovery (Art.32)
- VEND-SUPPLIER-01 Third parties and processors under agreement (Art.28)

## Unique controls


### UKGDPR-REP-01: UK representative
- **Domain:** privacy
- **Stage:** release
- **Applies when:** personal
- **Check:** An org without a UK establishment that is in scope names a representative in the UK.
- **Evidence:** Representative named in the notice.
- **Maps:** UK-GDPR Art.27
