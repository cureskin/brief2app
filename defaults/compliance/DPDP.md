# DPDP: India's Digital Personal Data Protection Act, 2023 and the DPDP Rules, 2025

Framework id `DPDP`, agent `compliance-dpdp`. The controls below turn the Act's duties of a Data Fiduciary into items an application team can build, test and show evidence for. Section numbers refer to the Act; "the Rules" are the Digital Personal Data Protection Rules, 2025. Check timelines and thresholds against the current text: the Rules phase obligations in over time and may be amended.

Not legal advice: the agents check engineering controls and collect evidence; the org's legal or privacy owner decides questions of law (for example whether a processing purpose is a legitimate use, or whether the org is a Significant Data Fiduciary).

## Applicability

- **Applies** when the app processes digital personal data (data about an identifiable individual, collected digitally or digitised later) within India, or outside India in connection with offering goods or services to people in India (Section 3).
- **Out of scope** when the app processes no personal data at all, or when neither the processing nor the data principals are in India. Record the reason in the plan.
- **Customer or public apps** with personal data of people in India: the full set below, except the conditional controls.
- **Internal tools with employee data only:** still in scope, usually on the legitimate use for employment (Section 7(i)) instead of consent. Smaller set: DPDP-SCOPE-01, DPDP-CONSENT-03, DPDP-PURPOSE-01, DPDP-SECURITY-01, DPDP-BREACH-01, DPDP-RETENTION-01, DPDP-RIGHTS-03, DPDP-CONTACT-01, DPDP-PROCESSOR-01 (when a third party gets personal data), DPDP-TRANSFER-01 (when data leaves India).
- **Conditional controls:** DPDP-CHILD-01 and DPDP-CHILD-02 when `childrenData` is true or the audience may include people under 18; DPDP-ACCURACY-01 when `automatedDecisions` is true or the data is disclosed to another fiduciary; DPDP-TRANSFER-01 when any region or third party is outside India; DPDP-SDF-01 only when the org says it is, or may be notified as, a Significant Data Fiduciary (ask the human).
- Marketing is a purpose of its own: when `marketing` is true, DPDP-CONSENT-01 needs a separate, optional consent for it.

## Controls

### DPDP-SCOPE-01: Personal data inventory
- **Act:** Sections 2(t), 4, 8(1)
- **Stage:** requirements, architecture
- **Check:** every personal data field is listed with its entity, purpose, lawful ground (consent or a named legitimate use), data principal category, where it is stored and who it is shared with.
- **Evidence:** data inventory table in the requirements or architecture, kept current by later PRs.

### DPDP-NOTICE-01: Notice
- **Act:** Section 5; the Rules on notice
- **Stage:** requirements, build
- **Check:** before or when consent is asked, a standalone notice in clear, plain language lists the personal data and the specific purpose of each item, how to withdraw consent, how to exercise rights and how to complain to the Data Protection Board; it is available in English or a language of the Eighth Schedule.
- **Evidence:** notice text and screen, a test that consent cannot be given without the notice shown, the notice version stored with each consent.

### DPDP-CONSENT-01: Valid consent
- **Act:** Section 6(1)-(3)
- **Stage:** requirements, build
- **Check:** consent is a clear affirmative action (no pre-ticked boxes), specific per purpose (no bundling; marketing separate and optional), limited to the data the purpose needs; the app records who consented, when, to which purposes and which notice version.
- **Evidence:** consent screen, consent record model and API, tests.

### DPDP-CONSENT-02: Withdrawal of consent
- **Act:** Section 6(4)-(6)
- **Stage:** build
- **Check:** withdrawing is as easy as giving consent (same place, same number of steps); after withdrawal the app stops the processing and erases the data within a stated time unless a law requires keeping it, and tells its processors to do the same.
- **Evidence:** withdrawal screen or API, the job or handler that stops processing and erases, tests.

### DPDP-CONSENT-03: Legitimate uses documented
- **Act:** Section 7
- **Stage:** requirements
- **Check:** processing without consent names the legitimate use it relies on (for example employment purposes, Section 7(i), or data the person gave voluntarily for a specified purpose, Section 7(a)); the human confirms it at G1.
- **Evidence:** the lawful ground column of the data inventory, the G1 decision.

### DPDP-PURPOSE-01: Purpose limitation and data minimisation
- **Act:** Sections 4, 6(1)
- **Stage:** requirements, architecture, build
- **Check:** each collected field maps to a stated purpose; no field is collected without one; data is not reused for a new purpose (analytics, AI training, marketing) without its own ground; third parties receive only what their purpose needs.
- **Evidence:** inventory-to-schema mapping, form and API field lists, payloads sent to third parties.

### DPDP-ACCURACY-01: Accuracy for decisions and disclosure
- **Act:** Section 8(3)
- **Stage:** build
- **Check:** where personal data drives a decision about the person or is disclosed to another fiduciary, the app keeps it complete, accurate and consistent (validation, a way to correct, the source and update time kept).
- **Evidence:** validation code, correction path, tests.

### DPDP-SECURITY-01: Reasonable security safeguards
- **Act:** Section 8(5); the Rules on security safeguards
- **Stage:** architecture, build
- **Check:** encryption, obfuscation or masking of personal data; access limited to those who need it; access to personal data logged and monitored so a breach can be detected; logs kept for at least the period the Rules set (one year); backups so processing can continue after a loss of data; processors bound to the same safeguards.
- **Evidence:** encryption settings, access control code, access logs and their retention setting, backup configuration.

### DPDP-BREACH-01: Breach notification readiness
- **Act:** Section 8(6); the Rules on breach intimation
- **Stage:** architecture, release
- **Check:** the app can detect a breach (alerts on unusual access or export) and the runbook covers informing the Data Protection Board and each affected person without delay, with the detailed report within the time the Rules set (72 hours); the app can list affected people and their contact details.
- **Evidence:** alert definitions, breach runbook, a query or job that lists affected people.

### DPDP-RETENTION-01: Retention and erasure
- **Act:** Section 8(7)-(8); the Rules on erasure
- **Stage:** architecture, build
- **Check:** each data class has a retention period; data is erased when the purpose is served or consent is withdrawn, unless a law requires keeping it; where the Rules set an inactivity period for the app's class, the person is told before erasure; processors erase too; backups age out.
- **Evidence:** retention table, deletion job and its schedule, tests, processor erasure calls.

### DPDP-RIGHTS-01: Right to access information
- **Act:** Section 11
- **Stage:** build
- **Check:** a person can get a summary of their personal data, the processing done and the fiduciaries and processors it was shared with, after verifying their identity.
- **Evidence:** access screen or API, export format, identity check, tests.

### DPDP-RIGHTS-02: Correction, completion, updating and erasure
- **Act:** Section 12
- **Stage:** build
- **Check:** a person can correct, complete, update and ask to erase their data; erasure removes it from the app's stores and processors unless a law requires keeping it, and the outcome is recorded.
- **Evidence:** screens or API, erasure handler, tests.

### DPDP-RIGHTS-03: Grievance redressal
- **Act:** Sections 8(10), 13; the Rules on grievance redressal
- **Stage:** requirements, build
- **Check:** a readily available way to raise a grievance; each one is tracked to a response within the period the Rules set (at most 90 days); the person is told they may complain to the Board after using it.
- **Evidence:** grievance form or channel, tracking record, response template.

### DPDP-RIGHTS-04: Nomination
- **Act:** Section 14
- **Stage:** requirements
- **Check:** customer-facing apps let a person nominate someone to exercise their rights in case of death or incapacity, or the plan records how the org handles it outside the app.
- **Evidence:** nomination screen or the documented process.

### DPDP-CONTACT-01: Contact for privacy questions
- **Act:** Section 8(9)
- **Stage:** build, release
- **Check:** the business contact of the Data Protection Officer (when there is one) or of the person who answers questions about processing is shown in the app and the notice.
- **Evidence:** screen or page with the contact, notice text.

### DPDP-CHILD-01: Verifiable parental consent
- **Act:** Section 9(1)
- **Stage:** build
- **Check:** before processing data of a child (under 18), the app obtains verifiable consent of a parent (or of the lawful guardian of a person with a disability) using a method the Rules allow, and records it.
- **Evidence:** age gate, parental consent flow, consent record, tests.

### DPDP-CHILD-02: No tracking or targeted advertising of children
- **Act:** Section 9(2)-(3)
- **Stage:** architecture, build
- **Check:** no tracking, behavioural monitoring or targeted advertising directed at children, and no processing likely to harm a child's well-being; analytics and ad SDKs are off or limited for child accounts.
- **Evidence:** analytics and SDK configuration per account type, tests.

### DPDP-PROCESSOR-01: Processors under contract
- **Act:** Section 8(1)-(2)
- **Stage:** requirements, architecture
- **Check:** every processor that gets personal data (cloud, AI provider, analytics, email, SMS) is listed and engaged under a valid contract; the fiduciary stays responsible for what they do with it.
- **Evidence:** processor list with purpose and data sent, the human's confirmation of contracts at G2.

### DPDP-TRANSFER-01: Processing outside India
- **Act:** Section 16
- **Stage:** architecture
- **Check:** every region and third party that stores or processes personal data outside India is listed; none is in a country the Central Government has restricted; any stricter sectoral rule on localisation (for example for payment data) is followed.
- **Evidence:** region list in the architecture, third-party regions, the check against the current restriction list.

### DPDP-SDF-01: Significant Data Fiduciary duties
- **Act:** Section 10
- **Stage:** requirements, release
- **Check:** if the org is a Significant Data Fiduciary: a Data Protection Officer based in India, an independent data auditor, periodic Data Protection Impact Assessments and audits that cover this app.
- **Evidence:** the human's answer on SDF status, DPIA reference for this app.
