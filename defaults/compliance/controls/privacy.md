# Privacy controls

Domain `privacy`, reviewed by the `compliance-privacy` agent. Each control is checked once for every applicable framework it maps to.

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

Applies when: a condition on the app profile, evaluated by `brief2app compliance scope` (plain code, no model). `always` means whenever a framework that needs the control applies.

### PRIV-INVENTORY-01: Records of personal data processing
- **Stage:** requirements, architecture
- **Applies when:** personal
- **Check:** Every personal data field is listed with its entity, purpose, lawful basis, data subject category, store, retention and recipients.
- **Evidence:** Data inventory or records-of-processing table in the requirements or architecture, kept current by later PRs.
- **Maps:** GDPR Art.30; UK-GDPR Art.30; LGPD Art.37; POPIA s17; PIPL Art.51 [verify]; ISO27701 7.2.8 [verify]; NIST-800-53 PM-5(1); ISO27001 A.5.34

### PRIV-NOTICE-01: Privacy notice at or before collection
- **Stage:** requirements, build
- **Applies when:** personal
- **Check:** A clear notice, shown before or when data is collected, lists the data, each purpose, recipients, retention, rights and how to exercise them, and how to complain.
- **Evidence:** Notice text and screen, the notice version stored with each consent or account, a test that collection does not happen before the notice.
- **Maps:** DPDP s5; GDPR Art.13, Art.14; UK-GDPR Art.13, Art.14; CCPA-CPRA 1798.100(a); LGPD Art.9; PIPEDA 4.2, 4.8; PDPA-SG s20; APP-AU APP 1, APP 5; POPIA s18; PIPL Art.17; APPI Art.21; ISO27701 7.3.2, 7.3.3 [verify]; NIST-800-53 PT-5; SOC2 P1.1; HIPAA 164.520; GLBA 12 CFR 1016.4; COPPA 312.4; FERPA 99.7

### PRIV-LAWFUL-01: Lawful basis for each purpose
- **Stage:** requirements
- **Applies when:** personal
- **Check:** Each processing purpose names its lawful basis (consent, contract, legal obligation, employment, a named legitimate use or interest); the human confirms non-consent bases at G1.
- **Evidence:** Lawful basis column of the data inventory, the G1 decision.
- **Maps:** DPDP s4, s7; GDPR Art.6; UK-GDPR Art.6; LGPD Art.7; PIPL Art.13; POPIA s11; PDPA-SG s13, s17 [verify]; ISO27701 7.2.2 [verify]; NIST-800-53 PT-2

### PRIV-CONSENT-01: Valid, specific and recorded consent
- **Stage:** requirements, build
- **Applies when:** personal and external
- **Check:** Where consent is the basis: a clear affirmative action (no pre-ticked boxes), one consent per purpose (nothing bundled, marketing separate and optional), and a record of who consented, when, to what and which notice version.
- **Evidence:** Consent screen, consent record model and API, tests.
- **Maps:** DPDP s6(1)-(3); GDPR Art.7; UK-GDPR Art.7; LGPD Art.8; PIPEDA 4.3; PDPA-SG s13, s14; PIPL Art.14; POPIA s11(1)(a); APP-AU APP 3.3; APPI Art.20(2), Art.27; ISO27701 7.2.3, 7.2.4 [verify]; NIST-800-53 PT-4; SOC2 P2.1; HIPAA 164.508

### PRIV-CONSENT-02: Withdrawal of consent and opt-out
- **Stage:** build
- **Applies when:** personal and external
- **Check:** Withdrawing consent or opting out is as easy as giving consent; afterwards the processing stops, recipients are told, and the data is erased unless a law requires keeping it.
- **Evidence:** Withdrawal or opt-out screen or API, the handler that stops processing, tests.
- **Maps:** DPDP s6(4)-(6); GDPR Art.7(3); UK-GDPR Art.7(3); LGPD Art.8 par.5, Art.18 IX; PIPEDA 4.3.8; PDPA-SG s16; PIPL Art.15; POPIA s11(2)(b), s11(3); CCPA-CPRA 1798.120, 1798.135; ISO27701 7.3.4 [verify]; NIST-800-53 PT-4(3); HIPAA 164.508(b)(5); GLBA 12 CFR 1016.10; COPPA 312.6

### PRIV-PURPOSE-01: Purpose limitation and data minimisation
- **Stage:** requirements, architecture, build
- **Applies when:** personal
- **Check:** Every collected field maps to a stated purpose; nothing is collected without one; data is not reused for a new purpose (analytics, AI training, marketing) without its own basis; recipients get only what their purpose needs.
- **Evidence:** Inventory-to-schema mapping, form and API field lists, payloads sent to third parties.
- **Maps:** DPDP s6(1); GDPR Art.5(1)(b), Art.5(1)(c), Art.25; UK-GDPR Art.5(1)(b), Art.5(1)(c), Art.25; LGPD Art.6 I, Art.6 III; PIPEDA 4.4, 4.5; PDPA-SG s18; PIPL Art.6; POPIA s10, s13, s15; APP-AU APP 3, APP 6; APPI Art.17, Art.18; CCPA-CPRA 1798.100(c); ISO27701 7.4.1, 7.4.2 [verify]; NIST-800-53 PT-3; HIPAA 164.502(b); SOC2 P3.1, P4.1; COPPA 312.7

### PRIV-ACCURACY-01: Accuracy and correction
- **Stage:** build
- **Applies when:** personal
- **Check:** Personal data is validated when entered, people can correct and complete their data, and data used for decisions about people keeps its source and update time.
- **Evidence:** Validation code, correction screen or API, tests.
- **Maps:** DPDP s8(3), s12; GDPR Art.5(1)(d), Art.16; UK-GDPR Art.5(1)(d), Art.16; LGPD Art.6 V, Art.18 III; PIPEDA 4.6, 4.9.5; PDPA-SG s22, s23; PIPL Art.8, Art.46; POPIA s16, s24; APP-AU APP 10, APP 13; APPI Art.22, Art.34; CCPA-CPRA 1798.106; ISO27701 7.4.3 [verify]; NIST-800-53 SI-18; HIPAA 164.526; FERPA 99.20; SOC2 P5.2, P7.1

### PRIV-RIGHTS-01: Access and portability requests
- **Stage:** build
- **Applies when:** personal
- **Check:** After verifying identity, a person can get their data and a summary of the processing and recipients, in a portable format where the law gives that right.
- **Evidence:** Access or export screen or API, export format, identity check, tests.
- **Maps:** DPDP s11; GDPR Art.15, Art.20; UK-GDPR Art.15, Art.20; LGPD Art.18 II, Art.18 V; PIPEDA 4.9; PDPA-SG s21; PIPL Art.45; POPIA s23; APP-AU APP 12; APPI Art.33; CCPA-CPRA 1798.110, 1798.115; ISO27701 7.3.6 [verify]; HIPAA 164.524; FERPA 99.10; COPPA 312.6; SOC2 P5.1

### PRIV-RIGHTS-02: Erasure requests
- **Stage:** build
- **Applies when:** personal
- **Check:** A person can ask for erasure; the data is removed from the app's stores and its processors unless a law requires keeping it, and the outcome is recorded and told to the person.
- **Evidence:** Erasure handler, processor deletion calls, tests, the record of completed requests.
- **Maps:** DPDP s12; GDPR Art.17; UK-GDPR Art.17; LGPD Art.18 VI; PIPL Art.47; POPIA s24; APPI Art.35; CCPA-CPRA 1798.105; ISO27701 7.3.6 [verify]; COPPA 312.6

### PRIV-RIGHTS-03: Objection, restriction and automated decisions
- **Stage:** build
- **Applies when:** automatedDecisions or features.ai
- **Check:** Decisions with legal or similarly significant effect made by automated means (including AI) can be explained, contested and reviewed by a person; people can object to or restrict processing where the law gives that right.
- **Evidence:** Decision explanation and review flow, objection handling, tests.
- **Maps:** GDPR Art.18, Art.21, Art.22; UK-GDPR Art.18, Art.21; UK-GDPR Art.22 [verify]; LGPD Art.20; PIPL Art.24; POPIA s71; CCPA-CPRA 1798.185(a)(16) [verify]; ISO27701 7.3.10 [verify]; EU-AI-Act Art.86

### PRIV-REQUESTS-01: Rights requests and grievances handled on time
- **Stage:** build, release
- **Applies when:** personal
- **Check:** Requests and complaints have a readily available channel, are identity-checked, tracked and answered within the legal deadline, and the person is told how to escalate to the regulator.
- **Evidence:** Request or grievance channel, tracking record, response templates, deadline settings.
- **Maps:** DPDP s8(10), s13; GDPR Art.12; UK-GDPR Art.12; LGPD Art.19; PIPEDA 4.10; PIPL Art.50; APPI Art.40 [verify]; CCPA-CPRA 1798.130; ISO27701 7.3.9 [verify]; HIPAA 164.530(d); SOC2 P8.1

### PRIV-CHILD-01: Children: age assurance and verifiable parental consent
- **Stage:** build
- **Applies when:** childrenData
- **Check:** Before processing a child's data, the app determines age and obtains verifiable consent of a parent or guardian, and records it.
- **Evidence:** Age gate, parental consent flow, consent record, tests.
- **Maps:** DPDP s9(1); GDPR Art.8; UK-GDPR Art.8; LGPD Art.14; PIPL Art.31; POPIA s35; COPPA 312.5; CCPA-CPRA 1798.120(c)

### PRIV-CHILD-02: Children: no tracking or targeted advertising
- **Stage:** architecture, build
- **Applies when:** childrenData
- **Check:** No tracking, behavioural monitoring, profiling for ads or sale of children's data; analytics and ad SDKs are off or limited for child accounts.
- **Evidence:** Analytics and SDK configuration per account type, tests.
- **Maps:** DPDP s9(3); COPPA 312.5; CCPA-CPRA 1798.120(c)

### PRIV-SENSITIVE-01: Sensitive categories of personal data
- **Stage:** requirements, build
- **Applies when:** sensitive
- **Check:** Sensitive data (health, financial, biometric, government ids, children's data and other special categories) has an explicit legal basis or explicit consent, stricter access and its own purpose.
- **Evidence:** Inventory rows for sensitive fields with their basis, access rules, consent screens.
- **Maps:** GDPR Art.9; UK-GDPR Art.9; LGPD Art.11; PIPL Art.28, Art.29; POPIA s26, s27; APP-AU APP 3.3; APPI Art.20(2); CCPA-CPRA 1798.121; NIST-800-53 PT-7

### PRIV-TRANSFER-01: Cross-border transfers
- **Stage:** architecture
- **Applies when:** personal and features.crossBorder
- **Check:** Every region and recipient outside the data subjects' country is listed with its legal transfer mechanism, and none is in a restricted destination.
- **Evidence:** Region and recipient list in the architecture, the transfer mechanism per recipient, the human's confirmation.
- **Maps:** DPDP s16; GDPR Art.44, Art.46; UK-GDPR Art.44, Art.46; LGPD Art.33; PIPEDA 4.1.3; PDPA-SG s26; PIPL Art.38, Art.39, Art.40; POPIA s72; APP-AU APP 8; APPI Art.28; ISO27701 7.5.1, 7.5.2 [verify]; ISO27018 A.12.1 [verify]

### PRIV-BREACH-01: Personal data breach notification
- **Stage:** architecture, release
- **Applies when:** personal
- **Check:** A breach of personal data can be detected, assessed and notified to the regulator and the affected people within the legal deadline; the app can list who is affected and how to reach them.
- **Evidence:** Breach runbook with the deadlines per law, alert definitions, a query or job listing affected people.
- **Maps:** DPDP s8(6); GDPR Art.33, Art.34; UK-GDPR Art.33, Art.34; LGPD Art.48; PIPEDA s10.1; PDPA-SG s26C, s26D [verify]; PIPL Art.57; POPIA s22; APP-AU Part IIIC; APPI Art.26; CCPA-CPRA 1798.82 [verify]; HIPAA 164.404, 164.408, 164.410; GLBA 16 CFR 314.4(j); ISO27018 A.10.1 [verify]; NIST-800-53 IR-8(1); SOC2 P6.6 [verify]

### PRIV-RETENTION-01: Retention limits and deletion
- **Stage:** architecture, build
- **Applies when:** always
- **Check:** Each data class has a retention period; data is deleted or anonymised when its purpose ends or consent is withdrawn, unless a law requires keeping it; processors delete too; backups age out.
- **Evidence:** Retention table, deletion job and its schedule, tests, processor deletion calls.
- **Maps:** DPDP s8(7); GDPR Art.5(1)(e); UK-GDPR Art.5(1)(e); LGPD Art.15, Art.16; PIPEDA 4.5.3; PDPA-SG s25; PIPL Art.19, Art.47; POPIA s14; APP-AU APP 11.2; APPI Art.22; CCPA-CPRA 1798.100(a)(3); ISO27701 7.4.7, 7.4.8 [verify]; ISO27018 A.10.3 [verify]; NIST-800-53 SI-12; COPPA 312.10; GLBA 16 CFR 314.4(c)(6); SOC2 P4.2, P4.3, C1.2; PCI-DSS 3.2.1; ISO27001 A.8.10; CIS-Controls 3.4, 3.5

### PRIV-DPO-01: Privacy contact or data protection officer
- **Stage:** release
- **Applies when:** personal
- **Check:** The contact of the data protection officer or the person who answers privacy questions is published in the app and the notice.
- **Evidence:** Screen or page with the contact, notice text.
- **Maps:** DPDP s8(9); GDPR Art.37; UK-GDPR Art.37; LGPD Art.41; PDPA-SG s11(3); PIPL Art.52; POPIA s55; PIPEDA 4.1

### PRIV-DPIA-01: Privacy impact assessment for high-risk processing
- **Stage:** requirements, architecture
- **Applies when:** sensitive or automatedDecisions or childrenData or features.ai
- **Check:** High-risk processing (sensitive data, automated decisions, children, AI, large-scale monitoring) has a documented impact assessment with risks and mitigations before it is built.
- **Evidence:** The impact assessment document and the requirements or ADRs that carry its mitigations.
- **Maps:** GDPR Art.35; UK-GDPR Art.35; LGPD Art.38; PIPL Art.55, Art.56; CCPA-CPRA 1798.185(a)(15) [verify]; ISO27701 7.2.5 [verify]; NIST-800-53 RA-8

### PRIV-MARKETING-01: Direct marketing consent and opt-out
- **Stage:** build
- **Applies when:** marketing
- **Check:** Marketing messages go only to people who agreed (or may lawfully receive them), every message has a working opt-out, and opt-outs are honoured across channels.
- **Evidence:** Marketing consent flag, unsubscribe link and handler, suppression list, tests.
- **Maps:** APP-AU APP 7; POPIA s69; PDPA-SG Part 9; CCPA-CPRA 1798.120; GDPR Art.21(2); UK-GDPR Art.21(2)

### PRIV-DISCLOSURE-01: Records of disclosures to third parties
- **Stage:** build
- **Applies when:** personal and thirdParties or personal and features.dataSharing
- **Check:** Each disclosure of personal data to another organisation is recorded (what, to whom, when, why) so it can be reported to the person or the regulator.
- **Evidence:** Disclosure log or audit events, a report of disclosures per person.
- **Maps:** HIPAA 164.528; FERPA 99.32; ISO27701 7.5.4 [verify]; ISO27018 A.6.2 [verify]; APPI Art.29, Art.30; SOC2 P6.2?, P6.7 [verify]
