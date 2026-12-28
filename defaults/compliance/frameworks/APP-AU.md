# APP-AU: Australian Privacy Act 1988 and Australian Privacy Principles

- **Id:** APP-AU
- **Category:** privacy
- **Text:** Australian Privacy Principles (APP n) and parts of the Act

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The APP-AU rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies to Australian government agencies and to organisations with annual turnover over AUD 3 million, and to some smaller ones (for example health service providers).

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-NOTICE-01 Privacy notice at or before collection (APP 1, APP 5)
- PRIV-CONSENT-01 Valid, specific and recorded consent (APP 3.3)
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (APP 3, APP 6)
- PRIV-ACCURACY-01 Accuracy and correction (APP 10, APP 13)
- PRIV-RIGHTS-01 Access and portability requests (APP 12)
- PRIV-SENSITIVE-01 Sensitive categories of personal data (APP 3.3)
- PRIV-TRANSFER-01 Cross-border transfers (APP 8)
- PRIV-BREACH-01 Personal data breach notification (Part IIIC)
- PRIV-RETENTION-01 Retention limits and deletion (APP 11.2)
- PRIV-MARKETING-01 Direct marketing consent and opt-out (APP 7)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (APP 11.1)
- IAM-AUTHN-01 Secure authentication and sessions (APP 11.1)
- LOG-EVENTS-01 Security event logging (APP 11.1)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (APP 11.1)
- OPS-BACKUP-01 Backup and recovery (APP 11.1)

## Unique controls


### APPAU-ANON-01: Anonymity and pseudonymity
- **Domain:** privacy
- **Stage:** requirements
- **Applies when:** personal and external
- **Check:** People can deal with the org anonymously or under a pseudonym unless that is impracticable or the law requires identification.
- **Evidence:** The requirement or the recorded reason it is impracticable.
- **Maps:** APP-AU APP 2
