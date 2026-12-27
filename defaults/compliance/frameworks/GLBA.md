# GLBA: US Gramm-Leach-Bliley Act Safeguards and Privacy Rules

- **Id:** GLBA
- **Category:** sector
- **Text:** FTC Safeguards Rule 16 CFR 314.4 and Regulation P 12 CFR 1016

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The GLBA rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org is a financial institution under GLBA (including non-banks such as lenders, brokers and tax preparers) and the app handles customer information.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-NOTICE-01 Privacy notice at or before collection (12 CFR 1016.4)
- PRIV-CONSENT-02 Withdrawal of consent and opt-out (12 CFR 1016.10)
- PRIV-BREACH-01 Personal data breach notification (16 CFR 314.4(j))
- PRIV-RETENTION-01 Retention limits and deletion (16 CFR 314.4(c)(6))
- IAM-AUTHZ-01 Server-side authorisation and least privilege (16 CFR 314.4(c)(1))
- IAM-AUTHN-01 Secure authentication and sessions (16 CFR 314.4(c)(1))
- IAM-MFA-01 Multi-factor authentication (16 CFR 314.4(c)(5))
- IAM-PRIV-01 Privileged access and access reviews (16 CFR 314.4(c)(1))
- LOG-EVENTS-01 Security event logging (16 CFR 314.4(c)(8))
- LOG-MONITOR-01 Monitoring and alerting (16 CFR 314.4(c)(8), 16 CFR 314.4(d)(2))
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (16 CFR 314.4(c)(3))
- APPSEC-DESIGN-01 Threat model and secure architecture (16 CFR 314.4(b))
- APPSEC-CODE-01 Secure coding (16 CFR 314.4(c)(4))
- APPSEC-REVIEW-01 Code review and secure delivery life cycle (16 CFR 314.4(c)(4))
- APPSEC-TEST-01 Security testing (16 CFR 314.4(d)(2))
- APPSEC-VULN-01 Vulnerability management (16 CFR 314.4(d)(2))
- OPS-ASSET-01 System and data asset inventory (16 CFR 314.4(c)(2))
- OPS-CHANGE-01 Change management (16 CFR 314.4(c)(7))
- OPS-INCIDENT-01 Incident response readiness (16 CFR 314.4(h))
- VEND-SUPPLIER-01 Third parties and processors under agreement (16 CFR 314.4(f))

## Unique controls

None: every GLBA duty the agents check is a common control.
