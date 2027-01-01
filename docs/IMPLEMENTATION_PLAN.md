# Implementation plan: milestone → files → checks

| Milestone | Files | Acceptance check (runnable) |
|---|---|---|
| **M1** Skeleton, schemas, config resolver | `.claude-plugin/*`, `package.json`, `schemas/*`, `lib/util/validate.mjs`, `lib/resolve-config.mjs`, `defaults/*`, `templates/*`, `skills/config`, `.github/workflows/ci.yml` | `claude plugin validate --strict .`; `test/resolve-config.test.mjs` (remote refs, cache, ETag, locking, fail-closed, cycles, blank orgConfigPath); ci.yml install smoke + `config show` |
| **M2** Orchestrator through G2 | `lib/state.mjs`, `lib/approvals.mjs`, `lib/profiles.mjs`, `lib/plan.mjs`, `skills/build`, `skills/approve`, `agents/leadership/*`, `hooks/scripts/policy-guard.mjs` | `test/cli.test.mjs` (G2 render with phases/exit criteria/forecast; headless pending gate → approve → resume; plan edit invalidates G2); `test/hooks.test.mjs` (Edit/Write blocked before G2, allowed after) |
| **M3** Discovery | `agents/customers/*`, `agents/research/*`, `workflows/gap-discovery.js`, `lib/gaps.mjs`, `defaults/nfr-checklist.md`, `skills/discover` | `test/plan-gaps.test.mjs` (cap at maxItems, no must without acceptance, unverified labels); `test/workflows.test.mjs` |
| **M4** Build loop | `agents/delivery/*`, `agents/review/*`, `workflows/parallel-review.js`, `lib/budget.mjs`, `hooks/scripts/{budget-check,artifact-check}.mjs`, STOP, `finish` | `test/state-approvals-budget.test.mjs` (warn 80 / block 100, ledger dedup); `test/hooks.test.mjs` (STOP, artifact contract); `plan batches` disjoint globs; local e2e smoke (`npm run e2e`) |
| **M5** Self-improvement and release | `agents/meta/retro.md`, `skills/retro`, `lib/{improve-target,gh-auth,redact,improve}.mjs`, `hooks/scripts/git-guard.mjs`, `.github/workflows/{improve-gate,release}.yml`, `.github/CODEOWNERS`, `docs/FORKING.md` | `test/redact-target-profiles.test.mjs` (secrets block, org data flagged, upstream vs fork target); `test/improve-flow.test.mjs` (fork fallback, token never in argv); `test/hooks.test.mjs` (git-guard block list); release-please PR bumps `plugin.json` |
| **M6** Hardening | `test/e2e/smoke.sh`, `npm run e2e`, `docs/{SECURITY,ORG-SETUP}.md` | local e2e smoke; FORKING.md walkthrough (plugin eval suite removed 2026-12-02) |

Local gate for every milestone: `npm test && npm run lint && npm run validate && claude plugin validate --strict .`
