# Secure Controls Framework (SCF) in brief2app

brief2app looks up Secure Controls Framework controls for the frameworks that apply to an app. The SCF is a reference catalogue used unmodified and attributed under CC BY-ND 4.0. It is the one approved exception to the plugin's adoption bar (human decision, 2026-12-27). Org tailoring lives in a separate overlay file (see [ORG-SETUP.md](../ORG-SETUP.md#9-compliance-scf-lookups-and-overlay-optional)), never in the catalogue.

> brief2app includes the Secure Controls Framework® (SCF) content, © Secure Controls Framework Council, LLC, used under the Creative Commons Attribution-NoDerivatives 4.0 International Public License (https://creativecommons.org/licenses/by-nd/4.0/legalcode.en). Source: https://securecontrolsframework.com. No changes were made to the SCF content. The SCF is provided as-is, without warranties (see the licence's disclaimer).

## Spike result (2026-12-27)

The question was whether SCF's framework mappings are machine-readable or exist only as PDFs. **They are machine-readable.** Every SCF control in the official JSON export lists its mappings to each framework ("focal document") with the framework's requirement ids. The STRM documents, which also give the relationship type and strength, are PDF-only, but brief2app does not need them.

### Official source

- **Repository:** https://github.com/securecontrolsframework/securecontrolsframework (the SCF Council's GitHub organisation; the project page links to https://securecontrolsframework.com).
- **Release:** 2026.4 (generated 2026-12-05). Folder `SCF 2026-4 - English (en-US)/`, pinned at commit `4c95e68fd87579e7a1b39bc9498c6da7bc7dfcda` ("Updated content for 2026.4 release"). Older releases move to `Archived Versions/`, so brief2app downloads from the commit URL, not from `main`.
- **Licence:** CC BY-ND 4.0. The repository has no licence file (GitHub reports no licence). The terms are on https://securecontrolsframework.com/terms-conditions/, which links the legal code at https://creativecommons.org/licenses/by-nd/4.0/legalcode.en. The JSON export carries no licence text either.

### Release layout (`SCF 2026-4 - English (en-US)/`)

| Path | Size | Form |
|---|---|---|
| `JSON/scf-full-2026.4.json` | 38,620,613 bytes | JSON: domains, controls (with mappings), authoritative sources, evidence requests, assessment objectives |
| `JSON/oscal-catalog-2026.4.json` | 62,218,151 bytes | NIST OSCAL 1.1.3 catalog (mappings flattened into `props`) |
| `JSON/oscal-assessment-plan-2026.4.json` | 12,686,709 bytes | OSCAL assessment plan |
| `Secure Controls Framework (SCF) - 2026-4.xlsx` | 4,824,997 bytes | Spreadsheet with one mapping column per framework |
| `Set Theory Relatiohship Mapping (STRM)/` | 273 files | PDF only, one per framework (relationship type and strength) |
| `SCF Standards/`, guides and models | | PDF |

`scf-full-2026.4.json` (schema version 2.0.0, generator "SCF OSCAL & JSON Generator" 1.1.0) holds 34 domains, 1,606 controls and 275 authoritative sources. Each control has `scf_id`, `scf_domain_identifier`, `scf_control_name`, the control text and question, and `mappings: [{ framework, focal_document_identifier, focal_document_name, ids: [...] }]`. Each authoritative source names its `focal_document_identifier`, title, source URL and its STRM PDF URL.

### Framework mappings brief2app needs

| Framework | SCF focal document(s) | SCF controls mapped |
|---|---|---|
| SOC 2 | `general-aicpa-tsc-2017` (AICPA TSC) | 407 |
| ISO 27001 | `general-iso-27001-2022` (clauses 4 to 10) and `general-iso-27002-2022` (Annex A controls) | 51 and 314 |
| GDPR | `emea-eu-gdpr-2016` | 43 |
| HIPAA | `usa-federal-law-hipaa-security-rule-2013` and `usa-federal-law-hipaa-simplification-2013` | 137 and 171 |
| PCI DSS | `general-pci-dss-4-0-1` (plus one source per SAQ) | 369 |
| DPDP | `apac-ind-dpdpa-2023` | 41 |

`defaults/compliance/scf.json` maps each brief2app framework id to its focal documents. Three catalogue frameworks have no SCF focal document in 2026.4 and stay unmapped: HITRUST, OWASP-ASVS and UK-GDPR (SCF maps the UK Data Protection Act 2018, which is a different text, so brief2app does not stand it in).

### Vendor or fetch

The JSON export is 38.6 MB, above the roadmap's 10 MB vendoring limit, so brief2app **does not vendor it**. `brief2app compliance scf fetch` downloads the pinned file into the plugin data dir at first use (the build's compliance step runs it) and checks its SHA-256 before saving it. Lookups, scope and gates never download: without the file they skip the SCF ids and say so.

- data dir: `$B2A_SCF_DIR`, else `$CLAUDE_PLUGIN_DATA/scf`, else `~/.brief2app/scf`, then `<release>/scf-full-<release>.json`;
- `vendor/scf/2026.4/` holds only `ATTRIBUTION.md` (licence name and URL, source URL, release, commit) and `SHA256SUMS` (`72a3395a85ed6cada9a979a89cee82b769219f7b6e3b64ea9174865653ec2b11  scf-full-2026.4.json`). No code path writes there.

The 4.8 MB spreadsheet would fit the limit, but reading it needs a zip and XML parser, which would be a new dependency. The OSCAL catalog is larger and carries the mappings only as flattened properties. The plain JSON export is the simplest unmodified source.

## How brief2app uses the SCF

- **Unmodified.** The file is loaded as published and checked against the pinned SHA-256. A mismatch refuses to load. brief2app never edits, trims, translates or rewrites SCF content, and never ships a cleaned copy.
- **Ids, titles and references only.** `lib/core/compliance/scf.mjs` exposes SCF ids, control titles, domain names and the mapping references (focal document and requirement ids). Its index keeps none of the control descriptions, questions, maturity criteria or assessment objectives, and no agent gets SCF text: generated agent profiles carry SCF ids only.
- **Attribution.** Every `compliance scf lookup` result and the SCF block of `compliance-scope.json` carry the attribution above.
- **Org overlay, kept separate.** An org selects or excludes SCF ids and adds notes in its own overlay file (`compliance.overlay` in the org config, `compliance-overlay.schema.json`). The overlay is a filter applied after loading. It cannot hold catalogue text: the schema allows only `select`, `exclude` (`{ id, reason }`) and `notes`.
- **Per-control SCF ids.** When the catalogue is loaded, `compliance-scope.json` lists, for each applicable brief2app control, the SCF controls that SCF itself maps to that control's clauses for the applying frameworks (a lookup join on SCF's published mappings, computed locally), plus the ids of the control's optional `SCF:` field. The overlay then filters them. No brief2app file currently has an `SCF:` field: writing one would be a brief2app-authored crosswalk to SCF ids, which needs the human's yes.
- **Off switch.** `compliance.scf.release: off` disables the lookup. Everything else in compliance works without it.

## Licence notes and open questions for the human

- CC BY-ND 4.0 allows reproducing and sharing the material "in whole or in part" unmodified, with attribution, including commercially. It forbids sharing adapted material.
- The SCF terms say the no-derivatives rule "includes utilizing Artificial Intelligence (AI) (or similar technologies) to leverage SCF content to generate policies, standards, procedures, metrics, risks, threats or other derivative content", and that an organisation "needs to purchase a commercial license to offer derivative SCF content". brief2app's agents get only SCF ids next to the clauses they already cite, and they review the org's own code. They do not generate policies or other documents from SCF content. Whether citing SCF ids in AI-written review findings is safe under that sentence is a question for the human and a lawyer.
- The terms also say SCF mappings must "appear exactly as published by the SCF Council". `compliance scf lookup` prints mapping ids exactly as published. The per-control join above selects SCF's own mappings but does not change them.
