# Access and identity controls

Domain `identity`, reviewed by the `compliance-identity` agent. Each control is checked once for every applicable framework it maps to.

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

Applies when: a condition on the app profile, evaluated by `brief2app compliance scope` (plain code, no model). `always` means whenever a framework that needs the control applies.

### IAM-AUTHZ-01: Server-side authorisation and least privilege
- **Stage:** requirements, architecture, build
- **Applies when:** always
- **Check:** A role model exists; every endpoint, job and screen checks authorisation on the server, denying by default, and checks ownership on every record access.
- **Evidence:** Role and permission matrix, guard or middleware code, authorisation tests (a user cannot reach another user's data).
- **Maps:** DPDP s8(5); GDPR Art.32; UK-GDPR Art.32; LGPD Art.46; PIPEDA 4.7; PDPA-SG s24; APP-AU APP 11.1; POPIA s19; PIPL Art.51; APPI Art.23; CCPA-CPRA 1798.100(e); COPPA 312.8; ISO27001 A.5.15, A.8.3; SOC2 CC6.1, CC6.3; NIST-CSF PR.AA; NIST-800-53 AC-3, AC-6; CIS-Controls 6.8; OWASP-ASVS V4; CSA-CCM IAM; FedRAMP AC-3, AC-6; CMMC AC.L2-3.1.1, AC.L2-3.1.5; NIS2 Art.21(2)(i); DORA Art.9; SOX-ITGC Access to programs and data; SAMA-CSF 3.3.5 [verify]; MAS-TRM 9 [verify]; HIPAA 164.308(a)(4), 164.312(a)(1); HITRUST 01.c [verify]; PCI-DSS 7.2; GLBA 16 CFR 314.4(c)(1); FERPA 99.31(a)(1)(ii) [verify]

### IAM-TENANT-01: Tenant isolation
- **Stage:** architecture, build
- **Applies when:** features.multiTenant
- **Check:** Every query, cache key, file path and job is scoped to the tenant; a user of one tenant cannot read or change another tenant's data, even with a guessed id.
- **Evidence:** Tenant scoping code (query filters, row-level security), cross-tenant access tests.
- **Maps:** ISO27001 A.8.3; ISO27017 CLD.9.5.1 [verify]; SOC2 CC6.1; NIST-800-53 SC-4 [verify]; OWASP-ASVS V4; CSA-CCM IVS [verify]

### IAM-AUTHN-01: Secure authentication and sessions
- **Stage:** architecture, build
- **Applies when:** always
- **Check:** Authentication uses the org identity provider (SSO/OIDC) or a vetted library; passwords, if any, are hashed with a slow algorithm; sessions expire and are invalidated on logout; failed logins are throttled.
- **Evidence:** Auth configuration, session settings, tests for expiry, logout and throttling.
- **Maps:** DPDP s8(5); GDPR Art.32; UK-GDPR Art.32; LGPD Art.46; PIPEDA 4.7; PDPA-SG s24; APP-AU APP 11.1; POPIA s19; PIPL Art.51; APPI Art.23; CCPA-CPRA 1798.100(e); COPPA 312.8; ISO27001 A.5.17, A.8.5; SOC2 CC6.1; NIST-CSF PR.AA; NIST-800-53 IA-2, IA-5, AC-12; CIS-Controls 5.2; OWASP-ASVS V2, V3; CSA-CCM IAM; FedRAMP IA-2, IA-5, AC-12; CMMC IA.L2-3.5.10, AC.L2-3.1.11; HIPAA 164.312(d), 164.312(a)(2)(iii); HITRUST 01.d [verify]; PCI-DSS 8.2, 8.3; GLBA 16 CFR 314.4(c)(1); SAMA-CSF 3.3.5 [verify]; MAS-TRM 9 [verify]

### IAM-MFA-01: Multi-factor authentication
- **Stage:** architecture, build
- **Applies when:** always
- **Check:** Administrators, privileged and remote access, and any users the frameworks name (for example anyone accessing customer information or card data) use MFA.
- **Evidence:** Identity provider MFA policy, admin route protection, tests or screenshots of the setting.
- **Maps:** ISO27001 A.8.5; SOC2 CC6.1; NIST-CSF PR.AA; NIST-800-53 IA-2(1), IA-2(2); CIS-Controls 6.3, 6.5; Essential-Eight Multi-factor authentication; FedRAMP IA-2(1), IA-2(2); CMMC IA.L2-3.5.3; NIS2 Art.21(2)(j); PCI-DSS 8.4; GLBA 16 CFR 314.4(c)(5); OWASP-ASVS V2; HITRUST 01.j [verify]; MAS-TRM 9 [verify]; DORA Art.9 [verify]

### IAM-PRIV-01: Privileged access and access reviews
- **Stage:** build
- **Applies when:** always
- **Check:** Administrator rights belong to named roles; granting and removing roles is audit-logged; the last administrator cannot be removed; leavers and dormant accounts lose access; access is reviewed periodically.
- **Evidence:** Admin role code, audit log entries for role changes, deprovisioning path, review record.
- **Maps:** ISO27001 A.5.18, A.8.2; SOC2 CC6.2, CC6.3; NIST-CSF PR.AA; NIST-800-53 AC-2, AC-6(5), AC-6(9); CIS-Controls 5.3, 5.4, 6.1, 6.2; Essential-Eight Restrict administrative privileges; FedRAMP AC-2, AC-6(5); CMMC AC.L2-3.1.7; SOX-ITGC Access to programs and data; HIPAA 164.308(a)(3), 164.308(a)(4); PCI-DSS 7.2.4, 8.2.6; HITRUST 01.e [verify]; SAMA-CSF 3.3.5 [verify]; MAS-TRM 9 [verify]; CSA-CCM IAM; GLBA 16 CFR 314.4(c)(1); ISO27018 A.11.10 [verify]

### IAM-SIGNUP-01: Public sign-up abuse protection
- **Stage:** build
- **Applies when:** features.publicSignup
- **Check:** Self-service sign-up verifies the email or phone, limits automated and bulk registrations (rate limits, bot checks) and does not reveal whether an account exists.
- **Evidence:** Sign-up flow, rate limit and bot-check settings, tests for enumeration.
- **Maps:** ISO27001 A.5.16; OWASP-ASVS V2, V11; SOC2 CC6.2 [verify]

### IAM-SOURCE-01: Access to source code and delivery pipelines
- **Stage:** build, release
- **Applies when:** always
- **Check:** Repositories are private to the org, the default branch is protected, CI secrets are scoped per environment, and production deploys need an approval.
- **Evidence:** Repository and branch protection settings, CI environment protection rules.
- **Maps:** ISO27001 A.8.4; SOC2 CC6.1; NIST-CSF PR.PS; NIST-800-53 CM-5; FedRAMP CM-5; CMMC CM.L2-3.4.5; SOX-ITGC Program change; HITRUST 10.j [verify]
