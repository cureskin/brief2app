# Essential-Eight: ASD Essential Eight

- **Id:** Essential-Eight
- **Category:** security
- **Text:** Australian Signals Directorate Essential Eight mitigation strategies

Not legal or certification advice: the agents check engineering controls and collect evidence. Mappings marked `[verify]` are best-effort citations to confirm against the current text before relying on them in an audit.

## Applicability

The Essential-Eight rule in `defaults/compliance/applicability.yaml` decides this from the app's facts (`brief2app compliance applicability`). The lines below explain the rule.

- Applies when the org follows the Essential Eight (Australian government and many Australian organisations).
- Most strategies target endpoints; the agents check the ones a software team owns.

## Common controls

From `controls/<domain>.md`; the mapping there is the source of the clauses listed here.

- IAM-MFA-01 Multi-factor authentication (Multi-factor authentication)
- IAM-PRIV-01 Privileged access and access reviews (Restrict administrative privileges)
- APPSEC-DEPS-01 Dependencies and software supply chain (Patch applications)
- APPSEC-VULN-01 Vulnerability management (Patch applications, Patch operating systems)
- OPS-BACKUP-01 Backup and recovery (Regular backups)

## Unique controls


### E8-APPCTRL-01: Application control on servers
- **Domain:** ops
- **Stage:** architecture, release
- **Applies when:** always
- **Check:** Only approved executables run on the servers or containers the team operates (read-only, minimal images; allowlisting where the platform supports it).
- **Evidence:** Image build files, runtime policy, admission controls.
- **Maps:** Essential-Eight Application control
