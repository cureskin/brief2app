# Operations and change controls

Domain `ops`, reviewed by the `compliance-ops` agent. Each control is checked once for every applicable framework it maps to.

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

Applies when: a condition on the app profile, evaluated by `brief2app compliance scope` (plain code, no model). `always` means whenever a framework that needs the control applies.

### OPS-ASSET-01: System and data asset inventory
- **Stage:** requirements, architecture
- **Applies when:** always
- **Check:** Services, data stores, environments, third-party services and their owners are listed and kept current.
- **Evidence:** Component and data-store list in the architecture or IaC, owners per component.
- **Maps:** ISO27001 A.5.9; NIST-CSF ID.AM; NIST-800-53 CM-8; FedRAMP CM-8; CIS-Controls 1, 2, 3.2; PCI-DSS 12.5.1; GLBA 16 CFR 314.4(c)(2); NIS2 Art.21(2)(i); DORA Art.8; CMMC CM.L2-3.4.1; HITRUST 07.a [verify]; SAMA-CSF 3.3.3 [verify]

### OPS-SSP-01: System security plan and boundary
- **Stage:** architecture, release
- **Applies when:** always
- **Check:** The system boundary, its components, data flows and how each required control is implemented are written down and kept with the release.
- **Evidence:** System security plan document linked from the release record.
- **Maps:** NIST-800-53 PL-2; FedRAMP PL-2; CMMC CA.L2-3.12.4

### OPS-CHANGE-01: Change management
- **Stage:** build, release
- **Applies when:** always
- **Check:** Each production change has a PR, green CI, an approval by someone other than the author and a release record with a rollback path; database migrations are reversible or have a stated recovery.
- **Evidence:** PR links, approvals, release record, migration files.
- **Maps:** ISO27001 A.8.32; SOC2 CC8.1; NIST-CSF PR.PS; NIST-800-53 CM-3, CM-4; FedRAMP CM-3, CM-4; CMMC CM.L2-3.4.3, CM.L2-3.4.4; PCI-DSS 6.5.1; SOX-ITGC Program change; GLBA 16 CFR 314.4(c)(7); CSA-CCM CCC; HITRUST 10.k [verify]; DORA Art.9 [verify]; SAMA-CSF 3.3.7 [verify]; MAS-TRM 7 [verify]

### OPS-CONFIG-01: Secure configuration as code
- **Stage:** architecture, build
- **Applies when:** always
- **Check:** Infrastructure and configuration are code with secure defaults and only the services the app needs; configuration changes go through review and drift is detected.
- **Evidence:** IaC files, configuration baselines, drift or config scan results.
- **Maps:** ISO27001 A.8.9; ISO27017 CLD.9.5.2 [verify]; SOC2 CC7.1; NIST-CSF PR.PS; NIST-800-53 CM-2, CM-6, CM-7; FedRAMP CM-2, CM-6, CM-7; CMMC CM.L2-3.4.1, CM.L2-3.4.2, CM.L2-3.4.6; CIS-Controls 4.1, 16.7; PCI-DSS 2.2; HITRUST 10.h [verify]; SAMA-CSF 3.3.8 [verify]; MAS-TRM 7 [verify]

### OPS-ENV-01: Separate environments
- **Stage:** architecture, release
- **Applies when:** always
- **Check:** Development, test and production are separate (accounts or projects, credentials, databases); production access is limited to the people who run it.
- **Evidence:** Environment list in the architecture or IaC, deploy workflow per environment, production access list.
- **Maps:** ISO27001 A.8.31; CIS-Controls 16.8; PCI-DSS 6.5.3, 6.5.4; SOX-ITGC Program change; NIST-800-53 CM-4(1) [verify]; HITRUST 09.d [verify]; MAS-TRM 6 [verify]

### OPS-BACKUP-01: Backup and recovery
- **Stage:** architecture, release
- **Applies when:** always
- **Check:** Every data store has encrypted backups with a stated RPO and RTO, kept separate from production, and a restore procedure that has been tried.
- **Evidence:** Backup configuration, restore runbook, the date and result of the last restore test.
- **Maps:** DPDP s8(5); GDPR Art.32; UK-GDPR Art.32; LGPD Art.46; PIPEDA 4.7; PDPA-SG s24; APP-AU APP 11.1; POPIA s19; PIPL Art.51; APPI Art.23; CCPA-CPRA 1798.100(e); COPPA 312.8; ISO27001 A.5.30, A.8.13; ISO27018 A.11.3 [verify]; SOC2 A1.2, A1.3; NIST-CSF PR.DS, RC.RP; NIST-800-53 CP-4, CP-9, CP-10; FedRAMP CP-9, CP-10; CIS-Controls 11.2, 11.3, 11.5; Essential-Eight Regular backups; CMMC MP.L2-3.8.9; HIPAA 164.308(a)(7)(ii)(A), 164.308(a)(7)(ii)(B); NIS2 Art.21(2)(c); DORA Art.11, Art.12; CSA-CCM BCR; HITRUST 09.l [verify]; MAS-TRM 8 [verify]

### OPS-INCIDENT-01: Incident response readiness
- **Stage:** release
- **Applies when:** always
- **Check:** A runbook says how incidents are detected, classified, escalated and contained, how evidence (logs) is preserved, who notifies regulators, customers and partners within which deadlines, and how lessons are recorded.
- **Evidence:** Runbook link, on-call and contact list, notification deadlines per framework, post-incident template.
- **Maps:** ISO27001 A.5.24, A.5.25, A.5.26, A.5.28; SOC2 CC7.3, CC7.4, CC7.5; NIST-CSF RS.MA, RS.CO; NIST-800-53 IR-4, IR-6, IR-8; FedRAMP IR-4, IR-6, IR-8; CMMC IR.L2-3.6.1, IR.L2-3.6.2; CIS-Controls 17; NIS2 Art.21(2)(b), Art.23; DORA Art.17, Art.19; HIPAA 164.308(a)(6); PCI-DSS 12.10.1; GLBA 16 CFR 314.4(h); CSA-CCM SEF; HITRUST 11.a [verify]; SAMA-CSF 3.3.15 [verify]; MAS-TRM 12 [verify]
