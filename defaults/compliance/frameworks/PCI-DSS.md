# PCI-DSS: PCI DSS v4.0.1

- **Id:** PCI-DSS
- **Category:** sector
- **Text:** PCI DSS v4.0.1 requirements

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The PCI-DSS rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the app stores, processes or transmits cardholder data or can affect the security of the cardholder data environment (including payment pages that load a provider's form).
- Using a provider's hosted payment page or fields reduces scope but does not remove it.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-RETENTION-01 Retention limits and deletion (3.2.1)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (7.2)
- IAM-AUTHN-01 Secure authentication and sessions (8.2, 8.3)
- IAM-MFA-01 Multi-factor authentication (8.4)
- IAM-PRIV-01 Privileged access and access reviews (7.2.4, 8.2.6)
- LOG-EVENTS-01 Security event logging (10.2)
- LOG-PROTECT-01 Log protection, retention and time synchronisation (10.3, 10.5.1, 10.6)
- LOG-MONITOR-01 Monitoring and alerting (10.4)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (3.5.1, 3.6, 4.2.1)
- DATA-SECRETS-01 Secrets management (8.6.2)
- DATA-MASK-01 Masking and non-production data (3.4.1, 6.5.5)
- APPSEC-CODE-01 Secure coding (6.2.4)
- APPSEC-REVIEW-01 Code review and secure delivery life cycle (6.2.3)
- APPSEC-TEST-01 Security testing (11.4)
- APPSEC-WEB-01 Web and API hardening (6.4.1 [verify])
- APPSEC-DEPS-01 Dependencies and software supply chain (6.3.2)
- APPSEC-VULN-01 Vulnerability management (6.3.1, 6.3.3, 11.3)
- OPS-ASSET-01 System and data asset inventory (12.5.1)
- OPS-CHANGE-01 Change management (6.5.1)
- OPS-CONFIG-01 Secure configuration as code (2.2)
- OPS-ENV-01 Separate environments (6.5.3, 6.5.4)
- OPS-INCIDENT-01 Incident response readiness (12.10.1)
- VEND-SUPPLIER-01 Third parties and processors under agreement (12.8)

## Unique controls


### PCI-SAD-01: No sensitive authentication data after authorisation
- **Domain:** sector
- **Stage:** architecture, build
- **Applies when:** features.payments
- **Check:** Full track data, card verification codes and PINs are never stored after authorisation, and never logged.
- **Evidence:** Data model, log samples, payment flow design.
- **Maps:** PCI-DSS 3.3.1

### PCI-SCOPE-01: Cardholder data environment scope
- **Domain:** sector
- **Stage:** architecture
- **Applies when:** features.payments
- **Check:** The systems that touch card data are identified and kept to a minimum (tokenisation, hosted fields, segmentation), and the scope is confirmed at least yearly.
- **Evidence:** Scope diagram, data flow, segmentation evidence.
- **Maps:** PCI-DSS 12.5.2

### PCI-SCRIPTS-01: Payment page scripts
- **Domain:** sector
- **Stage:** build, release
- **Applies when:** features.payments
- **Check:** Every script on payment pages is authorised, justified and integrity-checked, and changes to those pages are detected.
- **Evidence:** Script inventory, CSP or SRI configuration, change detection alerts.
- **Maps:** PCI-DSS 6.4.3, 11.6.1
