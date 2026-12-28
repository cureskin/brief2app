# LGPD: Brazil Lei Geral de Proteção de Dados

- **Id:** LGPD
- **Category:** privacy
- **Text:** Lei 13.709/2018 articles

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The LGPD rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when processing happens in Brazil, targets people in Brazil, or concerns data collected in Brazil (Art.3).

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-INVENTORY-01 Records of personal data processing (Art.37)
- PRIV-NOTICE-01 Privacy notice at or before collection (Art.9)
- PRIV-LAWFUL-01 Lawful basis for each purpose (Art.7)
- PRIV-CONSENT-01 Valid, specific and recorded consent (Art.8)
- PRIV-CONSENT-02 Withdrawal of consent and opt-out (Art.8 par.5, Art.18 IX)
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (Art.6 I, Art.6 III)
- PRIV-ACCURACY-01 Accuracy and correction (Art.6 V, Art.18 III)
- PRIV-RIGHTS-01 Access and portability requests (Art.18 II, Art.18 V)
- PRIV-RIGHTS-02 Erasure requests (Art.18 VI)
- PRIV-RIGHTS-03 Objection, restriction and automated decisions (Art.20)
- PRIV-REQUESTS-01 Rights requests and grievances handled on time (Art.19)
- PRIV-CHILD-01 Children: age assurance and verifiable parental consent (Art.14)
- PRIV-SENSITIVE-01 Sensitive categories of personal data (Art.11)
- PRIV-TRANSFER-01 Cross-border transfers (Art.33)
- PRIV-BREACH-01 Personal data breach notification (Art.48)
- PRIV-RETENTION-01 Retention limits and deletion (Art.15, Art.16)
- PRIV-DPO-01 Privacy contact or data protection officer (Art.41)
- PRIV-DPIA-01 Privacy impact assessment for high-risk processing (Art.38)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (Art.46)
- IAM-AUTHN-01 Secure authentication and sessions (Art.46)
- LOG-EVENTS-01 Security event logging (Art.46)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (Art.46)
- OPS-BACKUP-01 Backup and recovery (Art.46)
- VEND-SUPPLIER-01 Third parties and processors under agreement (Art.39)

## Unique controls

None: every LGPD duty the agents check is a common control.
