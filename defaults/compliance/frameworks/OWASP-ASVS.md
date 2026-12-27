# OWASP-ASVS: OWASP Application Security Verification Standard

- **Id:** OWASP-ASVS
- **Category:** security
- **Text:** OWASP ASVS 4.0.3 chapters (V1-V14); ASVS 5.0 renumbers them, so name the version the org uses

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The OWASP-ASVS rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org verifies its web apps and APIs against the ASVS (state the level, usually L2).

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- IAM-AUTHZ-01 Server-side authorisation and least privilege (V4)
- IAM-TENANT-01 Tenant isolation (V4)
- IAM-AUTHN-01 Secure authentication and sessions (V2, V3)
- IAM-MFA-01 Multi-factor authentication (V2)
- IAM-SIGNUP-01 Public sign-up abuse protection (V2, V11)
- LOG-EVENTS-01 Security event logging (V7)
- DATA-ENCRYPT-01 Encryption in transit and at rest, managed keys (V6, V9)
- DATA-SECRETS-01 Secrets management (V6, V14)
- APPSEC-REQ-01 Security requirements (V1)
- APPSEC-DESIGN-01 Threat model and secure architecture (V1)
- APPSEC-CODE-01 Secure coding (V5, V13)
- APPSEC-WEB-01 Web and API hardening (V3, V14)
- APPSEC-UPLOAD-01 File upload safety (V12)
- APPSEC-MOBILE-01 Mobile client security (V8, V9)
- APPSEC-BILLING-01 Billing and payment integrity (V11)
- APPSEC-DEPS-01 Dependencies and software supply chain (V14)

## Unique controls

None: every OWASP-ASVS duty the agents check is a common control.
