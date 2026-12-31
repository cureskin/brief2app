# CI and release

All third-party actions are pinned to commit SHAs. The Claude Code CLI is pinned to `2.1.334` in each workflow (`CLAUDE_CODE_VERSION`).

## Workflows

| Workflow | Trigger | Jobs |
|---|---|---|
| `ci.yml` | push to main, PRs, manual | **test**: Node 22/24/26 matrix, lint, tests with a 90% line-coverage gate, profile and example validation. **plugin** (check `plugin validate + install smoke`): `claude plugin validate --strict`, release metadata check, fork `repository` check, `claude plugin tag --dry-run`, install from the local marketplace, and `config show` with no org config. **policy**: agent profile validation, protected paths (fails self-improvement PRs, i.e. those labelled `self-improvement`), secrets scan of added lines. **ci-ok**: passes only if every `test (node N)` job, `plugin` and `policy` passed; this is the one name to require |
| `improve-gate.yml` | PRs to main (also on title/description edits and label changes), manual with a PR number | **gate**: PR metadata only. The title must be a Conventional Commit (the squash merge becomes the release-please commit); title, description and comments must hold no secrets; a `self-improvement` PR description must keep the retro sections (`## Problem`, `## How it was tested`). A new comment does not re-run it; editing the PR or pushing does |
| `release.yml` | push to main | release-please opens or updates a release PR. Merging it bumps `.claude-plugin/plugin.json` `version` and `CHANGELOG.md`, tags `brief2app--v<semver>`, verifies the tag with `claude plugin tag --dry-run`, and attests `plugin.json` provenance |

## Secrets and settings

| Name | Used by | Notes |
|---|---|---|
| `GITHUB_TOKEN` | all | default; release needs `contents`, `pull-requests`, `id-token` and `attestations` write access (declared in the workflow) |
| `PAT_GITHUB` (org secret) | release | release-please opens and updates the release PR with this token, so the PR's CI runs without manual approval (runs on PRs opened with `GITHUB_TOKEN` are held). Needs `contents` and `pull-requests` write on this repo |

Repository settings to apply:

1. Rulesets (Settings → Rules → Rulesets; no classic branch protection):
   - **`main`** (default branch): require a pull request (squash merge only; upstream requires no approvals because CodeRabbit reviews every PR, and a team with several maintainers can add code-owner review); require the `ci-ok` (from `ci.yml`) and `gate` (from `improve-gate.yml`) checks, with the branch up to date. These are the published check names; the individual jobs (`test (node N)`, `plugin validate + install smoke`, `policy`) are aggregated by `ci-ok`. Block deletion and force pushes. Repo and org admins may bypass only through a pull request;
   - **`release tags`** (`refs/tags/brief2app--v*`): block creating, moving and deleting release tags. Only repo and org admins bypass, so the `PAT_GITHUB` owner must be an admin for release-please to tag a release. Users who pin a tag can rely on it never moving.
2. Create the labels `self-improvement` and `brief2app` (`gh label create brief2app --repo <owner/repo> --color 5319e7 --description "Opened through brief2app"`). Every pull request opened through brief2app carries `brief2app`.
3. Make the `PAT_GITHUB` org secret available to this repo (release-please opens the release PR with it).
4. Replace `@yog27ray` in `.github/CODEOWNERS` with your maintainer and security teams.

## Coverage

`npm test` writes `lcov.info`. The Node 22 job uploads it to Codecov through GitHub OIDC, so no token is stored. Fork PRs can't get an OIDC token, so they upload without one, which Codecov allows for public repos. `codecov.yml` fails the project check if coverage drops by more than 1%, and fails the patch check below 80% on new lines. The 90% line gate in `npm test` stays as the hard floor. An outage at Codecov does not fail CI.

## E2E (local, through the claude CLI)

CI never calls the model, so this repo needs no Anthropic key. Generated projects are different. When their CI has Claude-powered jobs (evals of AI features, Claude code review), the `devops-release` agent wires those jobs to a repository secret, `EVAL_ANTHROPIC_API_KEY`, in the generated repo. Those jobs skip fork PRs and pin the model (no cost cap).

`npm run e2e` (`test/e2e/smoke.sh`) runs a tiny brief headless on a maintainer's machine with a logged-in `claude` CLI, auto-approves each gate, then runs the generated app's own tests. Run it before cutting a release.

There is no plugin eval suite. `npm test` covers what code enforces (gates, hooks, budgets), and each real run's retro proposes plugin improvements as a pull request (G5), which is reviewed like any other change.

