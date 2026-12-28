# CCPA-CPRA: California Consumer Privacy Act as amended by the CPRA

- **Id:** CCPA-CPRA
- **Category:** privacy
- **Text:** California Civil Code sections (1798.xxx) and the CCPA Regulations (Regs §)

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The CCPA-CPRA rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies to for-profit businesses that do business in California and meet a threshold (annual revenue, volume of consumers' data, or share of revenue from selling or sharing it).
- Employee and B2B contact data are in scope.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-NOTICE-01 Privacy notice at or before collection (1798.100(a))
- PRIV-CONSENT-02 Withdrawal of consent and opt-out (1798.120, 1798.135)
- PRIV-PURPOSE-01 Purpose limitation and data minimisation (1798.100(c))
- PRIV-ACCURACY-01 Accuracy and correction (1798.106)
- PRIV-RIGHTS-01 Access and portability requests (1798.110, 1798.115)
- PRIV-RIGHTS-02 Erasure requests (1798.105)
- PRIV-RIGHTS-03 Objection, restriction and automated decisions (1798.185(a)(16) [verify])
- PRIV-REQUESTS-01 Rights requests and grievances handled on time (1798.130)
- PRIV-CHILD-01 Children: age assurance and verifiable parental consent (1798.120(c))
- PRIV-CHILD-02 Children: no tracking or targeted advertising (1798.120(c))
- PRIV-SENSITIVE-01 Sensitive categories of personal data (1798.121)
- PRIV-BREACH-01 Personal data breach notification (1798.82 [verify])
- PRIV-RETENTION-01 Retention limits and deletion (1798.100(a)(3))
- PRIV-DPIA-01 Privacy impact assessment for high-risk processing (1798.185(a)(15) [verify])
- PRIV-MARKETING-01 Direct marketing consent and opt-out (1798.120)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (1798.100(e))
- IAM-AUTHN-01 Secure authentication and sessions (1798.100(e))
- LOG-EVENTS-01 Security event logging (1798.100(e))
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (1798.100(e))
- OPS-BACKUP-01 Backup and recovery (1798.100(e))
- VEND-SUPPLIER-01 Third parties and processors under agreement (1798.100(d) [verify])

## Unique controls


### CCPA-GPC-01: Opt-out preference signals
- **Domain:** privacy
- **Stage:** build
- **Applies when:** personal and external
- **Check:** Browser opt-out preference signals (Global Privacy Control) are honoured as a request to opt out of sale and sharing.
- **Evidence:** Signal handling code, tests.
- **Maps:** CCPA-CPRA Regs §7025

### CCPA-NONDISC-01: No discrimination for exercising rights
- **Domain:** privacy
- **Stage:** build
- **Applies when:** personal and external
- **Check:** People who exercise their rights are not charged more or given worse service, except as the law allows.
- **Evidence:** Pricing and feature rules, tests.
- **Maps:** CCPA-CPRA 1798.125
