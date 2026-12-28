# EU-AI-Act: EU Artificial Intelligence Act

- **Id:** EU-AI-Act
- **Category:** sector
- **Text:** Regulation (EU) 2024/1689 articles; obligations apply in stages from 2025 to 2027

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The EU-AI-Act rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org provides or deploys an AI system in the EU, or its output is used in the EU.
- Duties depend on the risk class: prohibited, high-risk (Annex III uses such as employment, credit, education), limited-risk transparency duties, or minimal risk.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-RIGHTS-03 Objection, restriction and automated decisions (Art.86)
- AI-RISK-01 AI system register and risk classification (Art.5, Art.6)
- AI-DATA-01 Data governance for AI (Art.10)
- AI-TRANSPARENCY-01 AI transparency to users (Art.13, Art.50)
- AI-OVERSIGHT-01 AI human oversight, evaluation and records (Art.12, Art.14, Art.15)

## Unique controls


### EUAI-DOCS-01: Technical documentation for high-risk AI
- **Domain:** thirdparty
- **Stage:** release
- **Applies when:** features.ai
- **Check:** A high-risk AI system has technical documentation, logs and conformity steps before it is placed on the market or used; exclude with the risk class reason otherwise.
- **Evidence:** Technical documentation, conformity assessment record.
- **Maps:** EU-AI-Act Art.11

### EUAI-FRIA-01: Fundamental rights impact assessment
- **Domain:** thirdparty
- **Stage:** requirements
- **Applies when:** features.ai
- **Check:** Deployers that must do so assess the impact of a high-risk AI system on fundamental rights before first use.
- **Evidence:** The assessment, or the reason the deployer is not required to.
- **Maps:** EU-AI-Act Art.27
