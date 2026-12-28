# CI scanner template

`security-scan.yml` is a GitHub Actions workflow that a target repo copies to `.github/workflows/security-scan.yml`. It runs three free scanners, each as its own job, and keeps their SARIF output as artifacts. brief2app maps that SARIF to its controls (`brief2app sarif map`), so the security and compliance reviewers start from findings JSON and the flagged diff hunks rather than the whole diff (ADR-027).

| Job (check name) | Tool | What it checks | Artifact |
|---|---|---|---|
| `b2a-scan-gitleaks` | Gitleaks CLI 8.30.1 (MIT) | Secrets in the commits of the PR, or of the push | `b2a-sarif-gitleaks` |
| `b2a-scan-trivy` | Trivy 0.77.0 (Apache-2.0) | `trivy fs --scanners vuln`: known vulnerabilities in the lockfiles' dependencies. `trivy config`: IaC, Dockerfile and Kubernetes misconfigurations. Optionally a custom compliance report | `b2a-sarif-trivy` |
| `b2a-scan-semgrep` | Semgrep CE engine 1.190.0 (LGPL-2.1, run as a CLI) | Only the org's own rules, including personal-data flow rules | `b2a-sarif-semgrep` (the SARIF plus a copy of the rule files) |

Not used: GitHub code scanning uploads (private repos need a paid licence), the Gitleaks Action (its org licence is unverified), Semgrep registry rules (Semgrep Rules License), a Semgrep login or the Semgrep AppSec Platform, OSV-Scanner (Trivy replaces it), Opengrep (Semgrep CE replaces it), Bearer (dropped: write personal-data flow rules for Semgrep instead), TruffleHog, Snyk and CodeQL.

## Adopting it

1. Copy `security-scan.yml` to `.github/workflows/` in the repo. If your default branch is not `main`, change it under `on.push.branches`.
2. Set the workflow-level `env` values, matching `security.scanners` in the org config:
   - `B2A_FAIL_ON`: the SARIF levels that fail a job (default `error`; `security.scanners.failOn`).
   - `B2A_SEMGREP_RULES`: the folder with the org's Semgrep rules in this repo (default `.semgrep`). If the rules live in another repo (`rulesRef: github:owner/repo/path@ref`), set `B2A_SEMGREP_RULES_REPO`, `B2A_SEMGREP_RULES_REF` (a tag or full sha) and `B2A_SEMGREP_RULES_PATH`. A private rules repo needs a read-only token in the secret `B2A_RULES_TOKEN`.
   - `B2A_TRIVY_COMPLIANCE`: optional path of a custom Trivy compliance spec. Its report (`trivy-compliance.json`) goes into the artifact for people to read; the mapper ignores it.
3. Permissions: the workflow asks only for `contents: read`. It needs no other token, no code-scanning permission and no secrets, except `B2A_RULES_TOKEN` for a private rules repo.
4. Leave the job names alone. The PR watcher (`watch-prs`) sees the `b2a-scan-<tool>` checks, and `sarif fetch` looks for `b2a-sarif-<tool>` artifacts.
5. If your workflow file has another name, set `security.scanners.workflow`.

**Pins.** The Gitleaks and Trivy binaries are release downloads checked against a pinned sha256 (`GITLEAKS_SHA256`, `TRIVY_SHA256`). The Semgrep image is pinned by digest, and every action by its full commit sha. To update a scanner, change its version and its sha256 or digest together, taken from the release's own checksum file (the image digest from the registry). No job retries a failed step: a failure is either a finding at a `failOn` level or a problem whose root cause gets fixed.

**What a job shows.** Each job writes a summary table and up to 10 annotations per level. GitHub limits annotations per step, so they are a summary only: the full results are in the SARIF artifact, which is kept for 14 days. A job fails only when it finds a result at a `B2A_FAIL_ON` level, or when the scanner itself fails (for example a rule file Semgrep cannot load).

**The Semgrep container.** The Semgrep job runs in the pinned `semgrep/semgrep` image (Alpine), as Semgrep's own CI docs do. The checkout and upload-artifact actions run inside it. A self-hosted runner that cannot run JavaScript actions in Alpine containers needs a glibc-based image pinned the same way.

## Baseline files (start small, reduce noise)

Start with a few rules and only `error` failing, then grow from there.

- **Gitleaks:** `.gitleaksignore` (fingerprints of accepted findings) is read automatically. A `.gitleaks-baseline.json` report in the repo root is passed as `--baseline-path`, so findings already in it are not reported again. `.gitleaks.toml` changes the rules or adds allowlists. On a PR, only the PR's commits are scanned.
- **Trivy:** `.trivyignore` (one vulnerability or check id per line, optionally with an expiry date) is read automatically.
- **Semgrep:** on a PR, `--baseline-commit` reports only findings that are new against the PR base. A `# nosemgrep: <rule-id>` comment marks an accepted line, and `.semgrepignore` excludes paths.

## Writing org Semgrep rules

Keep the rules in the org's repo (for example `security-rules/semgrep/`) or in the app repo's `.semgrep/` folder. Each file is a standard Semgrep rule file (`rules: [ { id, languages, severity, message, pattern…, metadata } ]`). Semgrep's `severity` becomes the SARIF level: `ERROR` → `error`, `WARNING` → `warning`, `INFO` → `note`. The job runs Semgrep with `--no-rewrite-rule-ids`, so the SARIF keeps the ids as you wrote them.

The mapper reads these `metadata` keys from the rule files. The job copies them into the artifact, so no network is needed:

| Key | Effect |
|---|---|
| `b2a-domain: <domain>` | The finding goes to that control domain (`privacy`, `appsec`, `identity`, `logging`, `data`, `ops`, `thirdparty`, `sector`). It wins over every other metadata rule |
| `b2a-controls: [<control id>, …]` | With `b2a-domain`: the brief2app control ids, for example `PRIV-DISCLOSURE-01`. Without them the domain's default controls from the rule map apply (privacy: `PRIV-PURPOSE-01`, `DATA-MASK-01`) |
| `category: personal-data` | The finding goes to `domain: privacy` with the personal-data controls (`PRIV-PURPOSE-01`, `DATA-MASK-01`), so the org does not list each rule id |
| `cwe: ["CWE-532: …"]` | The CWE fallback of `defaults/compliance/rule-map.yaml` applies when no other entry matches |
| `tags: [personal-data]` | Same as `category: personal-data` |

**Personal-data flow rules** replace Bearer. Write one rule per flow your apps must not have, for example:

```yaml
rules:
  - id: pii-to-logger
    languages: [typescript, javascript]
    severity: ERROR
    message: Personal data passed to a logger; log an id or a masked value instead
    patterns:
      - pattern: $LOGGER.$METHOD(..., $X.email, ...)
      - metavariable-regex: { metavariable: $METHOD, regex: ^(info|warn|error|debug)$ }
    metadata:
      category: personal-data
      cwe: ["CWE-532: Insertion of Sensitive Information into Log File"]
  - id: pii-to-third-party-http
    languages: [typescript, javascript]
    severity: WARNING
    message: Personal data sent to a third-party HTTP call; check the processor agreement and the disclosure record
    pattern: 'axios.post($URL, { ..., email: $E, ... })'
    metadata:
      b2a-domain: privacy
      b2a-controls: [PRIV-PURPOSE-01, PRIV-DISCLOSURE-01]
```

Coverage is only as good as these rules. Test them with `semgrep --test` next to small sample files, and add a rule whenever a review finds a flow the rules missed. The plugin ships no org rules: the examples above and the rules in `test/fixtures/sarif/` are synthetic.

To map rules by id instead of by metadata, add an org rule map (`compliance.ruleMap`, in the same format as `defaults/compliance/rule-map.yaml`). Its entries win over the plugin's.

## From SARIF to reviewer input

```sh
R/bin/b2a sarif fetch <run-id> --pr owner/repo#123          # gh run download of the head's b2a-sarif-* artifacts (read-only)
R/bin/b2a sarif map <run-id> --task T7 --sarif R/artifacts/sarif/owner-repo-123 \
  --base origin/main --head <head sha> --repo <repo dir>
```

`sarif map` writes `R/artifacts/phase-<P>/scanner-findings-<task>.json` (`schemas/scanner-findings.schema.json`) and `scanner-hunks-<task>.diff`. Each finding carries `tool`, `ruleId`, `cwe`, `severity`, its location, `controls`, `scf` (SCF ids from the run's compliance scope, or from the SCF lookup when it is downloaded) and `domain`. The hunks file holds only the hunks of `git diff base...head` that contain a finding's lines, and is empty when no finding is in the diff. Rule ids that no entry maps are listed under `unmapped` (domain `appsec`, no controls), so the rule map can grow.

Mapping precedence: the org's `compliance.ruleMap`, then the rule id (exact before wildcard), then rule metadata (`b2a-domain` first, then entries such as `category: personal-data` or Trivy's `vulnerability` / `misconfiguration` tags), then the CWE.

The optional claude-security adapter: under Claude Code with the claude-security plugin installed and `security.claudeSecurity: auto`, the security reviewer may also run its scan-changes and pass `CLAUDE-SECURITY-RESULTS.sarif` to `sarif map` as another `--sarif` folder. Under any other runtime, or with `off`, it is skipped and nothing depends on it.
