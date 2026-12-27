# APPI: Japan Act on the Protection of Personal Information

- **Id:** APPI
- **Category:** privacy
- **Text:** APPI articles as renumbered in 2022

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The APPI rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies to businesses handling personal information of people in Japan, including foreign businesses that serve them.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-NOTICE-01 Privacy notice at or before collection (Art.21)
- PRIV-CONSENT-01 Valid, specific and recorded consent (Art.20(2), Art.27)
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (Art.17, Art.18)
- PRIV-ACCURACY-01 Accuracy and correction (Art.22, Art.34)
- PRIV-RIGHTS-01 Access and portability requests (Art.33)
- PRIV-RIGHTS-02 Erasure requests (Art.35)
- PRIV-REQUESTS-01 Rights requests and grievances handled on time (Art.40 [verify])
- PRIV-SENSITIVE-01 Sensitive categories of personal data (Art.20(2))
- PRIV-TRANSFER-01 Cross-border transfers (Art.28)
- PRIV-BREACH-01 Personal data breach notification (Art.26)
- PRIV-RETENTION-01 Retention limits and deletion (Art.22)
- PRIV-DISCLOSURE-01 Records of disclosures to third parties (Art.29, Art.30)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (Art.23)
- IAM-AUTHN-01 Secure authentication and sessions (Art.23)
- LOG-EVENTS-01 Security event logging (Art.23)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (Art.23)
- OPS-BACKUP-01 Backup and recovery (Art.23)
- VEND-SUPPLIER-01 Third parties and processors under agreement (Art.25)

## Unique controls

None: every APPI duty the agents check is a common control.
