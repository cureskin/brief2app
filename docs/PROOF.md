# Proof of each change: pull request artifacts

Human request, 2026-12-31: developers must share proof of what they changed, a screenshot for a UI change and a flow proof for an API change, uploaded as a [pull request artifact](https://docs.github.com/en/pull-requests/reference/pull-request-artifacts). Decision and risks: [ADR-033](DECISIONS.md#adr-033-developers-publish-proof-of-their-change-as-a-pull-request-artifact).

## What is required

Every task PR has a `verification-report` artifact for its **current head commit**. A new push makes the earlier report stale, so a fix round publishes again before it returns.

| Change | The report holds |
|---|---|
| **UI** | Header lines, the commands run, pass and fail counts, and a **Screenshots** section: one image per changed screen and state (empty, loading, error, offline, success), taken with Playwright against mock or api-mode data; the base-branch screenshots go in **Before and after**. A short video (`.mp4`, `.mov`, `.webm`) or trace may be attached too. |
| **API** | The same header, commands and counts, a **Flow proof** section (the changed flow as a Markdown transcript from a local run or the e2e test: each request, its response status and key fields, e.g. `POST /orders -> 201 { "id": "ord_1" }`), and a **Tests** section with the names and results of the tests that cover it. |
| **Script** | Code with no HTTP surface: scripts, CLIs, jobs and migrations (files under a `scripts/`, `bin/` or `migrations/` folder), and test files wherever they sit (`*.test.*`, `*.spec.*`, `*.e2e.*`, or under a `test/`, `tests/`, `__tests__/`, `e2e/` or `spec/` folder), so a test-only change is never asked for request lines or screenshots. A UI folder name (`components/`, `pages/`, ...) under a `server/` or `backend/` folder is server code, not UI. The header, commands and counts, and a **Run transcript** section: the real output of the script or its tests in a code block. No request lines. |
| **CI, workflow or docs only** | The header, commands and counts, an **Output** section (command output in a code block) and **Why no screenshot or flow applies** (one line). |

A change that touches several kinds declares several types (`--type ui,api`). Every report carries `Head SHA`, `Change type`, `Data` (`mock`, `fixture`, `local` or `test`; `none` only for CI or docs changes; never production data), **Commands run**, **Results** with `Passed: <n>` and `Failed: <n>`, and **Before and after** (below). `b2a proof template --type <types>` prints the skeleton.

## Before and after

Human decision, 2027-01-01: "in the uploaded artifact it should have comparison what was before the change and what is now after the changes." Every report has a `## Before and after` section with one `###` heading per changed screen and state (UI), operation (API) or command (script, CI), each with a **Before** from the base branch and an **After** from the head:

| Change | Before | After |
|---|---|---|
| **UI** | A screenshot whose alt text starts with `Before` (`![Before: orders, empty](./orders-empty-before.png)`), or `Before: did not exist` for a new screen. | A screenshot whose alt text starts with `After`, attached like every image. |
| **API** | The same request and its response on the base, in a code block under a `Before:` line, or `Before: operation did not exist`. | The response on the head, in a code block under `After:`. |
| **Script** | The command output of the script, CLI, job or migration on the old code, in a code block under `Before:`, or `Before: command did not exist`. | The output on the new code, in a code block under `After:`. |
| **CI, workflow or docs** | The command output on the old code, in a code block under `Before:`. | The output on the new code, under `After:`. |

`proof publish` refuses a report without the section, a `###` part without both sides (an empty code block counts as missing), a UI report with no screenshot pair and an API, script or CI report with no code-block pair. `types.ui.minAttachments` still counts the images of **Screenshots** only; an After image may be the same file as a Screenshots image (reference it twice, attach it once).

**Taking the Before.** Never stash or switch the developer's worktree. Add a second worktree at the base ref and run the app or the request there, on its own port, with the same mock or fixture data: `git -C <worktree> fetch origin <base>`, `git -C <worktree> worktree add --detach <run-dir>/artifacts/proof/<task-id>/base origin/<base>`, install and start it, take the screenshots or requests, stop it, then `git -C <worktree> worktree remove <that dir>`. A screen, operation or command that the base does not have is `Before: did not exist`.

## The commands (`R/bin/b2a`, or `brief2app`)

```
proof template --type ui,api,script,ci
proof enable <run-id> [--human-approval]
proof publish <run-id> <owner/repo#n> --report <report.md> --type <types> --attach <file> --attach <file> --repo <worktree>
proof check <run-id> [<owner/repo#n>] [--head <sha>]
proof install
```

`proof publish` does, in order:

1. Reads the PR from GitHub (`gh pr view`): it must be open; the head sha is GitHub's. With `--repo <worktree>` the checkout must be at that head, and the changed files (`git diff <base>...HEAD`) must be covered by `--type`: a UI file needs `ui`, a file under a `scripts/`, `bin/` or `migrations/` folder needs `script` or `api`, other code needs `api`; only docs, CI files and dependency manifests or lock files (`package.json`, `package-lock.json`, `yarn.lock`, `go.sum` and similar) accept `ci`: a dependency bump proves itself with the scan and test output before and after.
2. Fills `{{HEAD_SHA}}` and validates the report for its types and the attachments (exist, image or video, at most 10 MB and 100 MB, at most 50, every referenced image is attached and has alt text, no linked images, no placeholders left).
3. Scrubs: authorization headers, cookies, token-like URL parameters and JSON fields, emails (except example and noreply addresses), international phone numbers, internal hosts and private IPs are masked, and the counts are in the result. Secret formats (GitHub, AWS, OpenAI and similar tokens, private keys, JWTs) are never masked silently: the publish is refused. An SVG attachment is text and gets the same check. Screenshots are pixels and cannot be scrubbed: take them from mock data.
4. Publishes with `gh pr-artifact publish <PR URL> --name verification-report --body-file <scrubbed copy> --commit <head sha> --attach ...` (installing the extension with `gh extension install github/gh-pr-artifact` once if it is missing), reads the artifact list back, and refuses a result that does not show the head.
5. Records the result in `R/artifacts/proof-records.json` and mirrors `proof` into the PR's `pr-tracker.json` entry.
6. With `proof.humanApproval.required`: resets the human sign-off for the new report (see **Human sign-off**).

`proof check` is read-only and for watchers: it prints `{ pr, head, status, state, reason }` (`state`: `ok`, `route`, `wait`, `off`) and exits 0, 4 (missing or stale, the developer publishes) or 5 (the list could not be read, or artifacts are unavailable and `whenUnavailable` is `block`). Without a PR it checks every open PR of the run.

## Enforcement

- `watch-prs` and `pr-digest` read `gh pr-artifact list <n> --commit all --json number,name,commitOid,updatedAt` for each open PR (one call per poll until the head has a report) and give the PR an item of kind `proof`: `proof-missing` (no report), `proof-stale` (the report is for an older head) or `proof-comment` (artifacts unavailable, see below). A `proof` item is `ROUTE` to the developer once the checks have reported, and a PR with one is never `MERGE`. The `MERGE` evidence lists `proof: verification-report for <head>`.
- A list that cannot be read (network, rate limit) is `WAIT` ("proof: could not be read"), never `ROUTE` and never `MERGE`.
- The merge rules in `skills/build/reference/phases.md` and the delivery manager's **Mergeable now** list require the proof line.
- Runs that started before proof existed have no `proof` key in their frozen effective config: `proof.required` is off for them. `proof enable <run-id>` records `proof: { required: true }` in that run's effective config, with its provenance, when the human wants proof there too (`--human-approval` also turns the sign-off on). It never turns anything off, and a run that already has a `proof` key is left as it is, apart from `--human-approval`.

## Human sign-off

Human decision, 2027-01-01: "is there some option where someone can verify the artifact or tell issues, so that a human can confirm the changes or suggest changes. This approval I would prefer to have alongside PR approval." With `proof.humanApproval.required: true` (off by default) a human signs off the report of each head, separately from the PR review:

- **Sign off:** read the verification report and add the label (`proof.humanApproval.label`, default `proof-approved`) to the PR. **Ask for changes:** leave review comments on the PR as usual; they become a fix round, the fix publishes a new report, and the sign-off is asked again.
- **Bound to the head.** The digest reads the label's newest `labeled` event (time and actor) from the PR snapshot (`timelineItems(itemTypes: [LABELED_EVENT])` in the same GraphQL query) and counts it only when it was added after both the head's proof was published (the artifact version's `updatedAt` from `gh pr-artifact list`, or the time of the marked fallback comment) and the head commit (`committedDate`), by an account that is not a bot or the run's `selfLogin`. A label from an earlier head, or from before a report was published again for the same head, does not count.
- **Verdict.** A PR whose proof is in order but has no counted sign-off is `WAIT` with "for the human: review the proof for <head> and add the <label> label", never `MERGE`, and the digest prints a `HUMAN <owner/repo#n> ...` line whatever the verdict, so the human can sign off while CI or the review is still running. With a counted sign-off, the `MERGE` evidence adds `proof approved: <label> by <login> for <head>`.
- **On every publish** `proof publish` creates the label on the repo when missing, removes it from the PR when it is there (it signed off an earlier report), and, with `proof.humanApproval.comment` (default true), posts or updates one sticky PR comment: "Proof updated for <short sha>: please review the verification report and add the <label> label". A failure in these steps is a warning in the result, never an undone publish; the digest does not count the old label anyway.
- **Guard.** An agent may remove the label (`gh pr edit <n> --repo <repo> --remove-label <label>`) but never add it: `gh pr edit --add-label <label>` is refused, because the sign-off is the human's. The guard reads the label from the run's effective config.

## Config

`proof` in the org config ([ORG-SETUP.md section 12](ORG-SETUP.md#12-proof-of-each-change-pull-request-artifacts)): `required` (default true), `humanApproval` (`required`, default false; `label`, default `proof-approved`; `comment`, default true), `artifactName`, `whenUnavailable` (`comment`, `block`, `skip`), and per change type `types.ui.minAttachments`, `types.api.minRequests` and `extraSections` for every type (`ui`, `api`, `script`, `ci`).

## The feature preview

Pull request artifacts are a GitHub **public preview** and each account enables them once: **Feature preview > Pull Request Artifacts > Enable** (the account the run's `gh` uses). What is documented: Markdown or HTML artifacts; images (PNG, JPG, GIF, WebP, SVG) up to 10 MB and videos (MP4, MOV, WebM) up to 100 MB, at most 50 attachments per publish; publishing the same name again updates it; each version can be tied to a commit; it works with `GITHUB_TOKEN`; Enterprise Server uploads are not supported. **Not documented, so unknown:** retention, total storage limits and who can see an artifact of a private repository. Check them before relying on artifacts for audit evidence.

When artifacts cannot be used (the preview is off for the account, or the extension cannot be installed), `whenUnavailable` decides. `comment` (default): the developer's publish posts the report as a PR comment that starts with `<!-- brief2app-proof head=<sha> name=verification-report -->`, attachments stay in `R/artifacts/proof/<owner>__<repo>__<n>/<short sha>/`, and the digest accepts the marked comment for that head only while artifacts are unavailable. `block`: the PR stays `WAIT` with "for the human" until the preview is enabled. `skip`: no proof is asked for. The failure wording of a disabled preview is not documented; the command treats a 403 or 404 from the list as "preview off" and keeps the first line of gh's message in the result.

## Limits

- The digest checks that a report exists for the head, not what is in it; `proof publish` checks the content before it publishes, and the reviewer reads it (with `proof.humanApproval`, a human signs it off). Anyone with write access can publish an artifact with that name by hand, and anyone with triage access can add the sign-off label; a run that shares the human's GitHub account cannot tell the human's label from its own except through the guard, which refuses the agent's `--add-label`.
- A report is bound to one head: after merging the default branch into the PR, publish again (the screenshots upload again).
- Personal data in a screenshot is not detected. Proof uses mock or fixture data only.
