# Application security controls

Domain `appsec`, reviewed by the `compliance-appsec` agent. Each control is checked once for every applicable framework it maps to.

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

Applies when: a condition on the app profile, evaluated by `brief2app compliance scope` (plain code, no model). `always` means whenever a framework that needs the control applies.

### APPSEC-REQ-01: Security requirements
- **Stage:** requirements
- **Applies when:** always
- **Check:** The requirements hold testable security requirements for authentication, authorisation, input validation, data protection, logging and the abuse cases of this app.
- **Evidence:** Requirement ids with acceptance criteria.
- **Maps:** ISO27001 A.8.26; NIST-800-53 SA-4; FedRAMP SA-4; OWASP-ASVS V1; NIS2 Art.21(2)(e); HITRUST 10.a [verify]; SAMA-CSF 3.3.6 [verify]; MAS-TRM 5 [verify]

### APPSEC-DESIGN-01: Threat model and secure architecture
- **Stage:** architecture
- **Applies when:** always
- **Check:** A threat model names assets, trust boundaries, threats and mitigations; the design applies least privilege, deny by default and defence in depth at each boundary; risks are assessed and accepted by a named person.
- **Evidence:** threat-model.md, architecture.json, ADRs, the risk decisions recorded at G2.
- **Maps:** ISO27001 A.8.27; SOC2 CC3.2; NIST-CSF ID.RA; NIST-800-53 SA-8, SA-11(2); FedRAMP SA-8; CIS-Controls 16.10, 16.14; OWASP-ASVS V1; CSA-CCM AIS; HIPAA 164.308(a)(1)(ii)(A); GLBA 16 CFR 314.4(b); CMMC RA.L2-3.11.1; DORA Art.8; NIS2 Art.21(2)(a); HITRUST 03.b [verify]; SAMA-CSF 3.3.6 [verify]; MAS-TRM 5 [verify]

### APPSEC-CODE-01: Secure coding
- **Stage:** build
- **Applies when:** always
- **Check:** Input is validated on the server, queries are parameterised, output is encoded, errors do not leak internals, and APIs enforce schemas and limits.
- **Evidence:** Validation code, CI SAST results, code review findings, tests for validation and error handling.
- **Maps:** ISO27001 A.8.28; NIST-800-53 SI-10, SI-11; FedRAMP SI-10, SI-11; OWASP-ASVS V5, V13; CIS-Controls 16.12; PCI-DSS 6.2.4; CSA-CCM AIS; GLBA 16 CFR 314.4(c)(4); NIS2 Art.21(2)(e); HITRUST 10.b [verify]; SAMA-CSF 3.3.6 [verify]; MAS-TRM 6 [verify]

### APPSEC-REVIEW-01: Code review and secure delivery life cycle
- **Stage:** build
- **Applies when:** always
- **Check:** Every change reaches the default branch through a reviewed PR with required CI checks (tests, lint, SAST); the reviewer is not the author.
- **Evidence:** Branch protection settings, CI workflow with required checks, review records per PR.
- **Maps:** ISO27001 A.8.25; SOC2 CC8.1; NIST-CSF PR.PS; NIST-800-53 SA-3, SA-11, SA-15; FedRAMP SA-3, SA-11; CIS-Controls 16.1, 16.12; PCI-DSS 6.2.3; SOX-ITGC Program development; GLBA 16 CFR 314.4(c)(4); CSA-CCM AIS; MAS-TRM 6 [verify]

### APPSEC-TEST-01: Security testing
- **Stage:** build, release
- **Applies when:** always
- **Check:** Tests cover authorisation, authentication failures and input validation; SAST, dependency and secret scans pass before release; internet-facing apps get a penetration test before first release and on major change, when the frameworks ask for one.
- **Evidence:** Test files and CI runs, QA report, scan results, penetration test report.
- **Maps:** ISO27001 A.8.29; NIST-800-53 SA-11, CA-8; FedRAMP SA-11, CA-8; CIS-Controls 16.13, 18; PCI-DSS 11.4; GLBA 16 CFR 314.4(d)(2); DORA Art.24, Art.25; NIS2 Art.21(2)(f); GDPR Art.32(1)(d); UK-GDPR Art.32(1)(d); HIPAA 164.308(a)(8) [verify]; CMMC CA.L2-3.12.1 [verify]; MAS-TRM 13 [verify]

### APPSEC-WEB-01: Web and API hardening
- **Stage:** build
- **Applies when:** always
- **Check:** Security headers, restrictive CORS, CSRF protection for cookie sessions, secure cookie flags, rate limits on expensive or sensitive endpoints, and debug features off in production.
- **Evidence:** Header and CORS configuration, rate limit settings, security header tests.
- **Maps:** OWASP-ASVS V3, V14; SOC2 CC6.6; NIST-800-53 SC-5 [verify]; PCI-DSS 6.4.1 [verify]

### APPSEC-UPLOAD-01: File upload safety
- **Stage:** build
- **Applies when:** features.fileUploads
- **Check:** Uploads are checked for type and size, scanned for malware, stored outside the web root under generated names, and served with safe content types.
- **Evidence:** Upload handler, scanner integration, storage configuration, tests with malicious files.
- **Maps:** OWASP-ASVS V12; ISO27001 A.8.7; SOC2 CC6.8; NIST-800-53 SI-3; FedRAMP SI-3; CMMC SI.L2-3.14.2; CIS-Controls 10; HIPAA 164.308(a)(5)(ii)(B)

### APPSEC-MOBILE-01: Mobile client security
- **Stage:** build
- **Applies when:** features.mobileApp
- **Check:** The mobile app holds no secrets in its bundle, validates TLS certificates, stores tokens and personal data only in the platform's secure storage, and clears them on logout.
- **Evidence:** Mobile config and storage code, network security configuration, tests.
- **Maps:** OWASP-ASVS V8, V9; ISO27001 A.8.28

### APPSEC-BILLING-01: Billing and payment integrity
- **Stage:** build
- **Applies when:** features.payments
- **Check:** Prices and amounts are computed on the server, payment provider webhooks are verified by signature and processed idempotently, card data never touches the app (hosted fields or redirect), and payments are reconciled.
- **Evidence:** Payment and webhook handlers, signature verification, idempotency keys, reconciliation job, tests.
- **Maps:** ISO27001 A.8.26; OWASP-ASVS V11; SOC2 PI1.3 [verify]

### APPSEC-DEPS-01: Dependencies and software supply chain
- **Stage:** build
- **Applies when:** always
- **Check:** Dependencies are pinned through a lockfile, come from trusted registries, are kept up to date, pass the org licence denylist and are listed (SBOM or inventory).
- **Evidence:** Lockfile, licence check, SBOM or dependency inventory, update policy.
- **Maps:** ISO27001 A.5.21; NIST-CSF GV.SC; NIST-800-53 SR-3, SA-22, CM-10; FedRAMP SR-3; CIS-Controls 16.4, 16.5; OWASP-ASVS V14; PCI-DSS 6.3.2; NIS2 Art.21(2)(d); Essential-Eight Patch applications; CSA-CCM STA

### APPSEC-VULN-01: Vulnerability management
- **Stage:** build, release
- **Applies when:** always
- **Check:** Dependency and container scans run in CI; known high and critical vulnerabilities are fixed within the org's deadline or have a recorded exception before release.
- **Evidence:** Scan results, fix records, exception notes in the release record.
- **Maps:** ISO27001 A.8.8; SOC2 CC7.1; NIST-CSF ID.RA; NIST-800-53 RA-5, SI-2; FedRAMP RA-5, SI-2; CIS-Controls 7.1, 7.4, 7.5; PCI-DSS 6.3.1, 6.3.3, 11.3; CMMC RA.L2-3.11.2, SI.L2-3.14.1; Essential-Eight Patch applications, Patch operating systems; NIS2 Art.21(2)(e); GLBA 16 CFR 314.4(d)(2); CSA-CCM TVM; HITRUST 10.m [verify]; SAMA-CSF 3.3.17 [verify]; MAS-TRM 13 [verify]
