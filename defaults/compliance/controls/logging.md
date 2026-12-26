# Logging and monitoring controls

Domain `logging`, reviewed by the `compliance-logging` agent. Each control is checked once for every applicable framework it maps to.

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

Applies when: a condition on the app profile, evaluated by `brief2app compliance scope` (plain code, no model). `always` means whenever a framework that needs the control applies.

### LOG-EVENTS-01: Security event logging
- **Stage:** architecture, build
- **Applies when:** always
- **Check:** Security events are logged as structured records with actor, action, target, result and UTC time: sign-in, failed sign-in, authorisation denials, admin actions, data exports and deletions. Logs hold no secrets, tokens or unmasked personal data.
- **Evidence:** Observability spec, logger calls, a log sample.
- **Maps:** DPDP s8(5); GDPR Art.32; UK-GDPR Art.32; LGPD Art.46; PIPEDA 4.7; PDPA-SG s24; APP-AU APP 11.1; POPIA s19; PIPL Art.51; APPI Art.23; CCPA-CPRA 1798.100(e); COPPA 312.8; ISO27001 A.8.15; ISO27017 CLD.12.4.5 [verify]; SOC2 CC7.2; NIST-CSF DE.CM; NIST-800-53 AU-2, AU-3, AU-12; CIS-Controls 8.2, 8.5; OWASP-ASVS V7; CSA-CCM LOG; FedRAMP AU-2, AU-3, AU-12; CMMC AU.L2-3.3.1, AU.L2-3.3.2; HIPAA 164.312(b); HITRUST 09.aa [verify]; PCI-DSS 10.2; GLBA 16 CFR 314.4(c)(8); DORA Art.10; SAMA-CSF 3.3.14 [verify]; MAS-TRM 12 [verify]

### LOG-PROTECT-01: Log protection, retention and time synchronisation
- **Stage:** architecture, release
- **Applies when:** always
- **Check:** Logs are append-only or tamper-evident, access to them is restricted, they are kept for the longest period the applicable frameworks require, and servers use synchronised UTC time.
- **Evidence:** Log storage settings, retention configuration, access policy, time sync configuration.
- **Maps:** ISO27001 A.8.15, A.8.17; NIST-800-53 AU-8, AU-9, AU-11; CIS-Controls 8.4, 8.10; FedRAMP AU-8, AU-9, AU-11; CMMC AU.L2-3.3.7, AU.L2-3.3.8; PCI-DSS 10.3, 10.5.1, 10.6; HITRUST 09.ac [verify]; DPDP Rules r6 [verify]

### LOG-MONITOR-01: Monitoring and alerting
- **Stage:** architecture, release
- **Applies when:** always
- **Check:** Health checks, error-rate and latency alerts, and alerts on unusual security events (failed login bursts, mass exports, privilege changes) go to someone on call; logs are reviewed.
- **Evidence:** Alert definitions, dashboards, on-call routing, log review record.
- **Maps:** ISO27001 A.8.16; ISO27017 CLD.12.4.5 [verify]; SOC2 CC7.2, CC7.3; NIST-CSF DE.CM, DE.AE; NIST-800-53 SI-4, AU-6; CIS-Controls 8.11; FedRAMP SI-4, AU-6; CMMC SI.L2-3.14.6, SI.L2-3.14.7; HIPAA 164.308(a)(1)(ii)(D), 164.308(a)(5)(ii)(C); PCI-DSS 10.4; GLBA 16 CFR 314.4(c)(8), 16 CFR 314.4(d)(2); DORA Art.10; HITRUST 09.ab [verify]; SAMA-CSF 3.3.14 [verify]; MAS-TRM 12 [verify]; CSA-CCM LOG
