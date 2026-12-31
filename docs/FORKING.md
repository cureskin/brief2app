# Running your own fork

These steps take you from a fork to a working install.

1. **Fork** `flashsprintsolutions/brief2app` to `<you>/brief2app` (for example `acme/brief2app`).
2. **Point the manifest at the fork.** In `.claude-plugin/plugin.json`, set `"repository": "https://github.com/acme/brief2app"` and `"homepage"`. CI (`ci check-repository`) fails until you do. This field is also where self-improvement PRs go.
3. **Owners.** In `.github/CODEOWNERS`, replace `@yog27ray` with your maintainer and security teams.
4. **Repo settings:**
   - rulesets: `main` (PR required, required checks `ci-ok` and `gate`, no force pushes) and `release tags` (`brief2app--v*` cannot be moved or deleted); see [CI.md](CI.md);
   - labels `self-improvement` and `brief2app` (every brief2app pull request carries `brief2app`; `brief2app improve open-pr` creates a missing label itself when the user may);
   - a `PAT_GITHUB` secret (repo or org) with `contents` and `pull-requests` write, which release-please uses to open release PRs whose CI runs without approval.
5. **E2E.** `npm run e2e` runs locally with a logged-in `claude` CLI, so CI needs no Anthropic key. See [CI.md](CI.md).
6. **Release.** Merge to `main` with Conventional Commits. release-please opens a release PR, and merging that PR tags `brief2app--v<x.y.z>`.
7. **Install** from the fork:
   ```sh
   claude plugin marketplace add https://github.com/acme/brief2app
   claude plugin install brief2app@brief2app
   claude plugin details brief2app
   ```
8. **Org config.** Follow [ORG-SETUP.md](ORG-SETUP.md).
9. **Check.** In any project, `/brief2app:config show` should list your org config as a source.

## Staying in sync with upstream

`git fetch upstream && git merge upstream/main`, both in the same checkout (never merge `FETCH_HEAD` after a fetch run in another worktree: `FETCH_HEAD` is per worktree). On a conflict in `plugin.json`, keep your `repository` value. Sending your own generic improvements upstream is optional: set `selfImprove.target: github:flashsprintsolutions/brief2app` in the org config.

## Users without push access

Self-improvement PRs are created with the user's own `gh` credentials. If the user cannot push to the target, the plugin forks the target to their account (`gh repo fork --clone=false`), pushes there, and opens the PR across forks.
