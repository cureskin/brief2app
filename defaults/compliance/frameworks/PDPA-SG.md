# PDPA-SG: Singapore Personal Data Protection Act 2012

- **Id:** PDPA-SG
- **Category:** privacy
- **Text:** PDPA sections and Parts

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The PDPA-SG rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies to organisations that collect, use or disclose personal data in Singapore.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-NOTICE-01 Privacy notice at or before collection (s20)
- PRIV-LAWFUL-01 Lawful basis for each purpose (s13, s17 [verify])
- PRIV-CONSENT-01 Valid, specific and recorded consent (s13, s14)
- PRIV-CONSENT-02 Withdrawal of consent and opt-out (s16)
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (s18)
- PRIV-ACCURACY-01 Accuracy and correction (s22, s23)
- PRIV-RIGHTS-01 Access and portability requests (s21)
- PRIV-TRANSFER-01 Cross-border transfers (s26)
- PRIV-BREACH-01 Personal data breach notification (s26C, s26D [verify])
- PRIV-RETENTION-01 Retention limits and deletion (s25)
- PRIV-DPO-01 Privacy contact or data protection officer (s11(3))
- PRIV-MARKETING-01 Direct marketing consent and opt-out (Part 9)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (s24)
- IAM-AUTHN-01 Secure authentication and sessions (s24)
- LOG-EVENTS-01 Security event logging (s24)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (s24)
- OPS-BACKUP-01 Backup and recovery (s24)

## Unique controls

None: every PDPA-SG duty the agents check is a common control.
