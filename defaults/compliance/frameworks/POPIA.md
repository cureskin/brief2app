# POPIA: South Africa Protection of Personal Information Act

- **Id:** POPIA
- **Category:** privacy
- **Text:** POPIA (Act 4 of 2013) sections

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The POPIA rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when personal information is processed by a responsible party domiciled in South Africa, or using means in South Africa.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-INVENTORY-01 Records of personal data processing (s17)
- PRIV-NOTICE-01 Privacy notice at or before collection (s18)
- PRIV-LAWFUL-01 Lawful basis for each purpose (s11)
- PRIV-CONSENT-01 Valid, specific and recorded consent (s11(1)(a))
- PRIV-CONSENT-02 Withdrawal of consent and opt-out (s11(2)(b), s11(3))
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (s10, s13, s15)
- PRIV-ACCURACY-01 Accuracy and correction (s16, s24)
- PRIV-RIGHTS-01 Access and portability requests (s23)
- PRIV-RIGHTS-02 Erasure requests (s24)
- PRIV-RIGHTS-03 Objection, restriction and automated decisions (s71)
- PRIV-CHILD-01 Children: age assurance and verifiable parental consent (s35)
- PRIV-SENSITIVE-01 Sensitive categories of personal data (s26, s27)
- PRIV-TRANSFER-01 Cross-border transfers (s72)
- PRIV-BREACH-01 Personal data breach notification (s22)
- PRIV-RETENTION-01 Retention limits and deletion (s14)
- PRIV-DPO-01 Privacy contact or data protection officer (s55)
- PRIV-MARKETING-01 Direct marketing consent and opt-out (s69)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (s19)
- IAM-AUTHN-01 Secure authentication and sessions (s19)
- LOG-EVENTS-01 Security event logging (s19)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (s19)
- OPS-BACKUP-01 Backup and recovery (s19)
- VEND-SUPPLIER-01 Third parties and processors under agreement (s20, s21)

## Unique controls

None: every POPIA duty the agents check is a common control.
