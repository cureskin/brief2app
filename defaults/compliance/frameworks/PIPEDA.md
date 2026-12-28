# PIPEDA: Canada Personal Information Protection and Electronic Documents Act

- **Id:** PIPEDA
- **Category:** privacy
- **Text:** PIPEDA Schedule 1 principles (4.x) and sections

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The PIPEDA rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies to private-sector organisations that collect, use or disclose personal information in the course of commercial activity in Canada (provincial laws may apply instead in some provinces).

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-NOTICE-01 Privacy notice at or before collection (4.2, 4.8)
- PRIV-CONSENT-01 Valid, specific and recorded consent (4.3)
- PRIV-CONSENT-02 Withdrawal of consent and opt-out (4.3.8)
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (4.4, 4.5)
- PRIV-ACCURACY-01 Accuracy and correction (4.6, 4.9.5)
- PRIV-RIGHTS-01 Access and portability requests (4.9)
- PRIV-REQUESTS-01 Rights requests and grievances handled on time (4.10)
- PRIV-TRANSFER-01 Cross-border transfers (4.1.3)
- PRIV-BREACH-01 Personal data breach notification (s10.1)
- PRIV-RETENTION-01 Retention limits and deletion (4.5.3)
- PRIV-DPO-01 Privacy contact or data protection officer (4.1)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (4.7)
- IAM-AUTHN-01 Secure authentication and sessions (4.7)
- LOG-EVENTS-01 Security event logging (4.7)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (4.7)
- OPS-BACKUP-01 Backup and recovery (4.7)
- VEND-SUPPLIER-01 Third parties and processors under agreement (4.1.3)

## Unique controls

None: every PIPEDA duty the agents check is a common control.
