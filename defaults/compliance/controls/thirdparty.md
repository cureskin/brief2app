# Third parties and AI controls

Domain `thirdparty`, reviewed by the `compliance-thirdparty` agent. Each control is checked once for every applicable framework it maps to.

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

Applies when: a condition on the app profile, evaluated by `brief2app compliance scope` (plain code, no model). `always` means whenever a framework that needs the control applies.

### VEND-SUPPLIER-01: Third parties and processors under agreement
- **Stage:** requirements, architecture
- **Applies when:** thirdParties
- **Check:** Every third-party service is listed with its purpose, the data sent to it and its region; the human confirms the agreement that covers it (terms, DPA, BAA, security clauses); data sent is limited to what the purpose needs.
- **Evidence:** Third-party table in the architecture or an ADR, the human's confirmation of agreements at G2.
- **Maps:** ISO27001 A.5.19, A.5.20, A.5.22, A.5.23; ISO27018 A.8.1 [verify]; SOC2 CC9.2, P6.4 [verify]; NIST-CSF GV.SC; NIST-800-53 SA-9; NIST-800-53 SR-6 [verify]; FedRAMP SA-9; CIS-Controls 15.1, 15.4; NIS2 Art.21(2)(d); DORA Art.28, Art.30; PCI-DSS 12.8; HIPAA 164.308(b)(1), 164.314(a); GLBA 16 CFR 314.4(f); CSA-CCM STA; HITRUST 05.k [verify]; SAMA-CSF 3.4 [verify]; DPDP s8(2); GDPR Art.28; UK-GDPR Art.28; LGPD Art.39; PIPEDA 4.1.3; PIPL Art.21; POPIA s20, s21; APPI Art.25; CCPA-CPRA 1798.100(d) [verify]; ISO27701 7.2.6 [verify]; COPPA 312.8; FERPA 99.31(a)(1)(i)(B); ISO42001 A.10

### AI-RISK-01: AI system register and risk classification
- **Stage:** requirements, architecture
- **Applies when:** features.ai
- **Check:** Each AI feature is listed with its purpose, model and provider, the people it affects and its risk class; prohibited uses are ruled out and high-risk uses have an impact assessment.
- **Evidence:** AI feature register, risk classification with reasons, impact assessment for high-risk uses.
- **Maps:** EU-AI-Act Art.5, Art.6; ISO42001 6.1.2, 6.1.4

### AI-DATA-01: Data governance for AI
- **Stage:** architecture, build
- **Applies when:** features.ai
- **Check:** Training, fine-tuning, retrieval and evaluation data has a known source and quality checks; personal data is not used for training without a basis; the provider's data-use terms (no training on our data, retention) are confirmed.
- **Evidence:** Data source list, quality checks, provider terms confirmation.
- **Maps:** EU-AI-Act Art.10; ISO42001 A.7

### AI-TRANSPARENCY-01: AI transparency to users
- **Stage:** build
- **Applies when:** features.ai
- **Check:** People are told when they interact with an AI system or see AI-generated content, and get instructions and limits of use where the frameworks require.
- **Evidence:** Disclosure text in the UI, content labels, user documentation.
- **Maps:** EU-AI-Act Art.13, Art.50; ISO42001 A.8

### AI-OVERSIGHT-01: AI human oversight, evaluation and records
- **Stage:** build, release
- **Applies when:** features.ai
- **Check:** AI outputs that affect people can be reviewed and overridden by a person; accuracy and robustness are measured with evals before release; inputs, outputs and decisions are logged so they can be traced.
- **Evidence:** Override flow, eval results per release, AI decision logs.
- **Maps:** EU-AI-Act Art.12, Art.14, Art.15; ISO42001 A.6, A.9
