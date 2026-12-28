# FERPA: US Family Educational Rights and Privacy Act

- **Id:** FERPA
- **Category:** sector
- **Text:** 34 CFR Part 99 sections

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The FERPA rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the app holds education records for a school or university that receives US Department of Education funds (as the institution or as its service provider).

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- PRIV-NOTICE-01 Privacy notice at or before collection (99.7)
- PRIV-ACCURACY-01 Accuracy and correction (99.20)
- PRIV-RIGHTS-01 Access and portability requests (99.10)
- PRIV-DISCLOSURE-01 Records of disclosures to third parties (99.32)
- IAM-AUTHZ-01 Server-side authorisation and least privilege (99.31(a)(1)(ii) [verify])
- VEND-SUPPLIER-01 Third parties and processors under agreement (99.31(a)(1)(i)(B))

## Unique controls


### FERPA-DISCLOSE-01: Consent before disclosing education records
- **Domain:** sector
- **Stage:** build
- **Applies when:** personal
- **Check:** Education records are disclosed only with written consent or under a listed exception, and redisclosure is limited.
- **Evidence:** Disclosure rules in the code, consent records, exception log.
- **Maps:** FERPA 99.30, 99.31, 99.33

### FERPA-DIRECTORY-01: Directory information opt-out
- **Domain:** sector
- **Stage:** build
- **Applies when:** personal
- **Check:** Students or parents can opt out of the disclosure of directory information, and the app honours it.
- **Evidence:** Opt-out flag and its use in every directory listing or export, tests.
- **Maps:** FERPA 99.37
