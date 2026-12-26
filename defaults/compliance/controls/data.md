# Data protection and cryptography controls

Domain `data`, reviewed by the `compliance-data` agent. Each control is checked once for every applicable framework it maps to.

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

Applies when: a condition on the app profile, evaluated by `brief2app compliance scope` (plain code, no model). `always` means whenever a framework that needs the control applies.

### DATA-ENCRYPT-01: Encryption in transit and at rest, managed keys
- **Stage:** architecture, build
- **Applies when:** always
- **Check:** TLS for all traffic, encryption at rest for data stores and backups, current algorithms only, keys in a managed KMS with rotation, no home-made cryptography.
- **Evidence:** Architecture data-store entries, IaC or cloud settings, TLS configuration, KMS key policy.
- **Maps:** DPDP s8(5); GDPR Art.32; UK-GDPR Art.32; LGPD Art.46; PIPEDA 4.7; PDPA-SG s24; APP-AU APP 11.1; POPIA s19; PIPL Art.51; APPI Art.23; CCPA-CPRA 1798.100(e); COPPA 312.8; ISO27001 A.8.24; ISO27018 A.11.6 [verify]; SOC2 CC6.1, CC6.7; NIST-CSF PR.DS; NIST-800-53 SC-8, SC-12, SC-13, SC-28; CIS-Controls 3.10, 3.11; OWASP-ASVS V6, V9; CSA-CCM CEK; FedRAMP SC-8, SC-12, SC-13, SC-28; CMMC SC.L2-3.13.8, SC.L2-3.13.10, SC.L2-3.13.16; HIPAA 164.312(a)(2)(iv), 164.312(e)(2)(ii); HITRUST 10.f [verify]; PCI-DSS 3.5.1, 3.6, 4.2.1; GLBA 16 CFR 314.4(c)(3); NIS2 Art.21(2)(h); DORA Art.9 [verify]; SAMA-CSF 3.3.9 [verify]; MAS-TRM 10 [verify]

### DATA-FIPS-01: FIPS 140 validated cryptography
- **Stage:** architecture
- **Applies when:** always
- **Check:** Cryptography protecting regulated federal data uses FIPS 140 validated modules (validated TLS endpoints, KMS, libraries in FIPS mode).
- **Evidence:** Module validation certificate numbers, cloud FIPS endpoint configuration.
- **Maps:** FedRAMP SC-13; CMMC SC.L2-3.13.11; NIST-800-53 SC-13

### DATA-SECRETS-01: Secrets management
- **Stage:** build, release
- **Applies when:** always
- **Check:** No secrets in code, config files, logs or client bundles; secrets come from the org secret manager, are rotated, and a secret scanner runs in CI.
- **Evidence:** Secret-scan results, config loading code, secret manager references in IaC.
- **Maps:** ISO27001 A.5.17; SOC2 CC6.1; NIST-CSF PR.DS; NIST-800-53 IA-5, SC-12; OWASP-ASVS V6, V14; FedRAMP IA-5; PCI-DSS 8.6.2; CSA-CCM CEK

### DATA-MASK-01: Masking and non-production data
- **Stage:** architecture, build
- **Applies when:** personal or features.payments
- **Check:** Sensitive values are masked in screens, logs and exports where the full value is not needed; production personal or payment data is not copied to development or test unless masked or de-identified first.
- **Evidence:** Masking code, seed or anonymisation scripts, log samples.
- **Maps:** ISO27001 A.8.11, A.8.33; NIST-800-53 PM-25; PCI-DSS 3.4.1, 6.5.5; GDPR Art.25, Art.32(1)(a); UK-GDPR Art.25, Art.32(1)(a); ISO27701 7.4.5 [verify]

### DATA-LEAK-01: Exports and leakage prevention
- **Stage:** build
- **Applies when:** personal or features.dataSharing
- **Check:** Bulk exports, downloads and outbound APIs are authorised, limited to what the caller may see, rate-limited and audit-logged.
- **Evidence:** Export endpoints and their authorisation checks, audit events for exports, tests.
- **Maps:** ISO27001 A.8.12; SOC2 CC6.7; NIST-800-53 AC-4; CIS-Controls 3.3 [verify]; CSA-CCM DSP
