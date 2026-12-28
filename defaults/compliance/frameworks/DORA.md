# DORA: EU Digital Operational Resilience Act

- **Id:** DORA
- **Category:** security
- **Text:** Regulation (EU) 2022/2554

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The DORA rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org is an EU financial entity, or an ICT third-party provider to one, and the app supports its services.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- IAM-AUTHZ-01 Server-side authorisation and least privilege (Art.9)
- IAM-MFA-01 Multi-factor authentication (Art.9 [verify])
- LOG-EVENTS-01 Security event logging (Art.10)
- LOG-MONITOR-01 Monitoring and alerting (Art.10)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (Art.9 [verify])
- APPSEC-DESIGN-01 Threat model and secure architecture (Art.8)
- APPSEC-TEST-01 Security testing (Art.24, Art.25)
- OPS-ASSET-01 System and data asset inventory (Art.8)
- OPS-CHANGE-01 Change management (Art.9 [verify])
- OPS-BACKUP-01 Backup and recovery (Art.11, Art.12)
- OPS-INCIDENT-01 Incident response readiness (Art.17, Art.19)
- VEND-SUPPLIER-01 Third parties and processors under agreement (Art.28, Art.30)

## Unique controls


### DORA-REGISTER-01: Register of ICT third-party arrangements
- **Domain:** thirdparty
- **Stage:** architecture, release
- **Applies when:** thirdParties
- **Check:** Every ICT third-party service the app uses is in the entity's register of information with the function it supports.
- **Evidence:** Register entries for the app's providers.
- **Maps:** DORA Art.28(3)

### DORA-TLPT-01: Threat-led penetration testing
- **Domain:** appsec
- **Stage:** release
- **Applies when:** always
- **Check:** When the entity is required to run threat-led penetration testing, the app's critical functions are in its scope.
- **Evidence:** TLPT scope including the app, or the human's answer that the entity is not required.
- **Maps:** DORA Art.26
