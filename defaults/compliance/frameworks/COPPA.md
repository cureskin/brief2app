# COPPA: US Children's Online Privacy Protection Rule

- **Id:** COPPA
- **Category:** sector
- **Text:** 16 CFR Part 312 sections, as amended in 2025

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The COPPA rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the app is directed to children under 13, or the org has actual knowledge that it collects personal information from children under 13.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-NOTICE-01 Privacy notice at or before collection (312.4)
- PRIV-CONSENT-02 Withdrawal of consent and opt-out (312.6)
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (312.7)
- PRIV-RIGHTS-01 Access and portability requests (312.6)
- PRIV-RIGHTS-02 Erasure requests (312.6)
- PRIV-CHILD-01 Children: age assurance and verifiable parental consent (312.5)
- PRIV-CHILD-02 Children: no tracking or targeted advertising (312.5)
- PRIV-RETENTION-01 Retention limits and deletion (312.10)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (312.8)
- IAM-AUTHN-01 Secure authentication and sessions (312.8)
- LOG-EVENTS-01 Security event logging (312.8)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (312.8)
- OPS-BACKUP-01 Backup and recovery (312.8)
- VEND-SUPPLIER-01 Third parties and processors under agreement (312.8)

## Unique controls


### COPPA-SECPROG-01: Written children's data security program
- **Domain:** sector
- **Stage:** release
- **Applies when:** childrenData
- **Check:** A written information security program covers children's personal information, with a named coordinator and yearly risk assessment.
- **Evidence:** The program document and the last assessment.
- **Maps:** COPPA 312.8 [verify]
