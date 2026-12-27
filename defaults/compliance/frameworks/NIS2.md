# NIS2: EU NIS2 Directive

- **Id:** NIS2
- **Category:** security
- **Text:** Directive (EU) 2022/2555, as transposed into national law

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The NIS2 rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org is an essential or important entity under NIS2 (by sector and size) in an EU member state.
- The national transposition may add detail: check the member state's law.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- IAM-AUTHZ-01 Server-side authorisation and least privilege (Art.21(2)(i))
- IAM-MFA-01 Multi-factor authentication (Art.21(2)(j))
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (Art.21(2)(h))
- APPSEC-REQ-01 Security requirements (Art.21(2)(e))
- APPSEC-DESIGN-01 Threat model and secure architecture (Art.21(2)(a))
- APPSEC-CODE-01 Secure coding (Art.21(2)(e))
- APPSEC-TEST-01 Security testing (Art.21(2)(f))
- APPSEC-DEPS-01 Dependencies and software supply chain (Art.21(2)(d))
- APPSEC-VULN-01 Vulnerability management (Art.21(2)(e))
- OPS-ASSET-01 System and data asset inventory (Art.21(2)(i))
- OPS-BACKUP-01 Backup and recovery (Art.21(2)(c))
- OPS-INCIDENT-01 Incident response readiness (Art.21(2)(b), Art.23)
- VEND-SUPPLIER-01 Third parties and processors under agreement (Art.21(2)(d))

## Unique controls

None: every NIS2 duty the agents check is a common control.
