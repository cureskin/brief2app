# Proof of each change: pull request artifacts

Human request, 2026-12-31: developers must share proof of what they changed, a screenshot for a UI change and a flow proof for an API change, uploaded as a [pull request artifact](https://docs.github.com/en/pull-requests/reference/pull-request-artifacts). Decision and risks: [ADR-033](DECISIONS.md#adr-033-developers-publish-proof-of-their-change-as-a-pull-request-artifact).

## What is required

Every task PR has a `verification-report` artifact that still holds for its head.

**A report stays valid across later commits** (human decision, 2027-01-02: "we don't need to re generate proof on every small fixes also like handling a review comment if there is no change which can impact the proof"). `proof publish --repo <worktree>` records the **proven files** in `proof-records.json`: the PR's changed files at that head (prose such as `*.md` aside, unless it is an eval prompt or a dependency manifest) and the test files the capture commands name. When the head moves, `proof check` and the digest compare the report's commit with the head (`gh api repos/<repo>/compare/<proof head>...<head>`):

- no proven file changed (a review reply, a change elsewhere, a default-branch merge that leaves them alone): the report is **present**, with its `headSha` and the `commitsSince`; nothing is republished;
- a proven file changed (a fix to it, even a lint fix, or a default-branch merge that brings a change to it): `proof-stale`, so capture and publish again for the head;
- the report is also stale when there is nothing to compare: published without `--repo` at the head, from another run, as a PR comment, after rewritten history, or when GitHub lists 300 or more changed files.

The check is by file. A later commit that changes behaviour only through a file the PR had not touched is not flagged: the developer publishes again when they know the report no longer shows what the code does.

| Change | The report holds |
|---|---|
| **UI** | Header lines (`Data: local`), the commands run, pass and fail counts, a **Differences from the mocks** list, and in **Before and after** the real-backend `Setup:` line and the screenshots the evidence-only e2e test takes of each changed screen and state on the base and on the head (see **The standard for UI proof**). A short video (`.mp4`, `.mov`, `.webm`) or trace may be attached too. |
| **API** | The same header, commands and counts, a **Tests** section with the names and results of the tests that cover it, and in **Before and after** the test's output on the base and on the head. No request lines. |
| **Script** | Code with no HTTP surface: scripts, CLIs, jobs and migrations (files under a `scripts/`, `bin/`, `migrations/`, `ci/` or `tools/` folder), and test files (including eval or fixture data such as `*.eval.json`) wherever they sit (`*.test.*`, `*.spec.*`, `*.e2e.*`, or under a `test/`, `tests/`, `__tests__/`, `e2e/` or `spec/` folder), so a test-only change is never asked for screenshots. A UI folder name (`components/`, `pages/`, ...) under a `server/` or `backend/` folder is server code, not UI. The header, commands and counts, and a **Run transcript** section: the real output of the script or its tests in a code block. No request lines. |
| **Eval** | A prompt or eval-suite change (a file under the repo profile's `evalPaths`, for example `src/prompt/**`). Its proof is repeated eval runs, not one failing test: a fix for answers that vary between runs passes on the base most of the time, so a single test cannot fail there. The header, the commands that ran the suite, counts, and an **Eval runs** section: `Gateway: real` (never a mock) and a table with one row per scenario, failed/runs before on the base and after on the head, the same number of runs each (for example 79/200 before and 0/200 after). `proof publish` checks the section and needs no `proof capture` for an eval-only report. |
| **CI, workflow or docs only** | The header, commands and counts, an **Output** section (command output in a code block) and **Why no screenshot or flow applies** (one line). |

A change that touches several kinds declares several types (`--type ui,api`). Every report carries `Head SHA`, `Change type`, `Data` (`mock`, `fixture`, `local` or `test`; `none` only for CI or docs changes; never production data), **Commands run**, **Results** with `Passed: <n>` and `Failed: <n>`, and **Before and after** (below). `b2a proof template --type <types>` prints the skeleton.

## Before and after

Human rules, 2027-01-01: "in the uploaded artifact it should have comparison what was before the change and what is now after the changes"; "ideally proof should be uploaded by logs of a test case which was failing and now passing for backend codes, and for ui it can be test screen shot of the scenario being replicated"; "no proof uploaded should be based on dummy html file or logs which are just created to confirm how it is expected to be".

Every report has a `## Before and after` section with one `###` part per changed behaviour. **`proof publish` writes the section from `proof capture` records**; the developer never types a log or draws a screenshot there (the template holds only a comment that shows the shape). Each part is a `Test:` line and one side-by-side table (human review, 2027-01-01):

```
### POST /orders keeps the note

Test: `npx jest test/orders.e2e.test.ts -t "keeps the note"` at 1a2b3c4 (base 9f8e7d6)

| Before (main 9f8e7d6) | After (head 1a2b3c4) |
| --- | --- |
| <pre>FAIL ... expected 201, received 400</pre> | <pre>PASS ... keeps the note</pre> |
| exit 1, 2.0 s | exit 0, 1.8 s |
```

For a UI part the first row holds the two screenshots and the second row the results with each side's output.

| Change | Each part holds |
|---|---|
| **API, script, CI** | A `Test:` line (the test command, the head commit and the base commit), then the same test's output on the base (`Before`, normally failing) and on the head (`After`, passing), each in a code block with its commit, exit code and duration. A change with no behaviour change (a refactor, a migration) captures a test that passes on both sides, marked "no behaviour change". |
| **UI** | The `Test:` line, then the screenshots the e2e test took of the scenario on the base (alt text `Before: ...`) and on the head (`After: ...`), with each side's output. A screen that the base does not have shows as the failing test's screenshot and its failure lines. |

`proof capture <run-id> <owner/repo#n> --test "<command>" --worktree <head worktree> [--base <ref>] [--screenshots <dir>] [--title "<part title>"] [--evidence-test <file> --into <path>] [--no-behaviour-change] [--setup "<ui setup>"] [--fault "<browser-side fault>"] [--timeout-sec <n>] [--lines <n>]`:

1. Refuses a head worktree with uncommitted changes (the evidence is of a commit). `--base` defaults to the PR's base branch tip (`gh pr view --json baseRefName`, then `git fetch origin <base>`, `origin/<base>`).
2. Adds a temporary worktree at the base (`git worktree add --detach`), never touching the developer's worktree, and gets its dependencies: a link to the head's `node_modules` when the lockfiles are the same, else `npm ci` (or `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile`).
3. Runs the command in the base worktree, then in the head worktree, each with a timeout (default 600 s), and records the commit, exit code, duration and the last lines of output (default 80). It never edits the output.
4. With `--screenshots <dir>` (relative to each worktree), copies only the images created after that side's run started, and the page text files (`<name>.txt`) the e2e test saved next to them.
5. Appends one part to `R/artifacts/proof/<owner>__<repo>__<n>/capture.json` (`schemas/proof-capture.schema.json`) with a sha256 of each output and image, and removes the temporary worktree.
6. **Re-capture replaces.** A later capture with the same `--title` on the same head commit supersedes the earlier one: the old part stays in `capture.json` marked `supersededBy: <new id>` (the record stays honest), and `proof publish` ignores it, so a wrong capture (for example one taken without `--no-behaviour-change` that passes on the base) never blocks publishing once a correct one is taken. Parts with different titles both stay.

Run it once per changed behaviour. `proof publish` then takes the parts for the PR's current head and lists as a problem (**Problems never stop the upload**, below):

- a part whose test does not pass on the head, or passes on the base without `--no-behaviour-change` (or fails on the base with it);
- no capture for the head (capture again after every new commit);
- a `## Before and after` the developer wrote by hand: a code block or an image in it that does not hash-match a capture record of the head;
- an image attachment that is not a screenshot captured for the head (videos and traces pass through);
- an `.html` attachment: an HTML file is never evidence (it is left out of the upload);
- a UI capture whose page text or test output holds one of `proof.demoMarkers` (default `Demo data`, `Sample data`, `Demo mode`, case-insensitive). A UI capture with no page text gets a warning.

**The standard for UI proof** (human approval of the #332 UI proof, 2027-01-01: "this look good, we can update the plugin and org file with this"):

1. **The backend is real.** The UI evidence test drives the app built with every feature on its real data source (`VITE_DATA_SOURCE=api` or the repo's equivalent), never a demo or sample data mode, against the real backend service started locally from its base branch: its real stores (for example MongoDB and Redis) on the task's port plus 1000, and the backend's own local sign-in stand-in (for example its e2e fake OAuth server). Records are seeded through the API, or through the repo's own seed or fixture helpers when the API cannot (the Setup line says which). The committed happy-flow e2e tests run on fixtures, so the real-backend captures use **evidence-only tests** (below).
2. **Setup line.** The section starts with one `Setup:` line, recorded with `proof capture --setup "<...>"` and rendered by publish: the UI base and head commits with the data-source flag, the backend repo and commit, the stores, how sign-in and seeding worked, and the ports. For example `Setup: UI 9f8e7d6 -> 1a2b3c4 with VITE_DATA_SOURCE=api; org/api at 4d5e6f7 from main, local MongoDB and Redis on 4017/4018, sign-in by its e2e fake OAuth server, records seeded through the API; app on 3017, API on 4016`. `proof publish` lists a UI report without a Setup line that holds a commit sha as a problem.
3. **Faults.** A state the real service cannot produce on its own, such as one endpoint failing while the others work, may be produced by a browser-side route fault in the evidence test (for Playwright, `page.route`). Record it with `proof capture --fault "<what>"`: the part then says `fault injected in the browser: <what>`, and the report never calls it the backend's behaviour.
4. **Differences from the mocks.** A UI report has a `## Differences from the mocks` section: a short list of what the real backend did that the fixtures or mocks did not, with an observation you could not confirm marked `(unconfirmed)`, or `- none found`.
5. **Look at every image.** Open every screenshot before publishing. The demo marker check stays: have the e2e test save the page text next to each screenshot (for Playwright: `fs.writeFileSync('<name>.txt', await page.locator('body').innerText())` beside `page.screenshot({ path: '<name>.png' })`) or assert that no demo banner is shown (proof screenshots once showed a "Demo data: this page shows sample data" banner).

**Evidence-only tests.** Committed e2e tests stay happy flows only; edge cases stay in unit and integration tests. When the change is proven by a scenario that is not a happy flow, write an **evidence-only** test outside the repo (`R/artifacts/proof/<task-id>/evidence-tests/<name>`) and pass `--evidence-test <file> --into <path in the repo>`: capture copies it into both worktrees at that path, runs the command, and removes it from both (with any folder it created). It refuses a path that is tracked in the repo or already exists. The part records the test's source, its sha256 and `evidenceOnly: true`, and the report shows "Evidence-only test (not committed)" with the source in a collapsed `<details>` block. The test is never committed.

**Approval.** The PR approval is the proof approval (human decision, 2027-01-01: "lets consider then pr approved as proof approved, no need of separate process of proof approval"). The reviewer reads the report before approving, and a report that still holds for the head must exist before merge.

## The commands (`R/bin/b2a`, or `brief2app`)

```
proof template --type ui,api,script,ci
proof enable <run-id>
proof capture <run-id> <owner/repo#n> --test "<command>" --worktree <worktree> [--base <ref>] [--screenshots <dir>] [--title "<part>"] [--evidence-test <file> --into <path>] [--no-behaviour-change] [--setup "<ui setup>"] [--fault "<browser-side fault>"]
proof publish <run-id> <owner/repo#n> --report <report.md> --type <types> --attach <file> --attach <file> --repo <worktree>
proof check <run-id> [<owner/repo#n>] [--head <sha>]
proof install
```

`proof publish` does, in order:

1. Reads the PR from GitHub (`gh pr view`): it must be open; the head sha is GitHub's. With `--repo <worktree>` the checkout must be at that head, and the changed files (`git diff <base>...HEAD`) should be covered by `--type`: a UI file needs `ui`, a file under a `scripts/`, `bin/`, `migrations/`, `ci/` or `tools/` folder needs `script` or `api`, other code needs `api`; only docs, CI files and dependency manifests or lock files (`package.json`, `package-lock.json`, `yarn.lock`, `go.sum` and similar) accept `ci`: a dependency bump proves itself with the scan and test output before and after.
2. Fills `{{HEAD_SHA}}`, renders **Before and after** from the head's capture records (above), adds the captured screenshots to the attachments, and validates the report for its types and the attachments (exist, image or video, never HTML, at most 10 MB and 100 MB, at most 50, every referenced image is attached and has alt text, no linked images, no placeholders left, every `###` part has a `Test:` line with a commit and both sides).
3. Scrubs: authorization headers, cookies, token-like URL parameters and JSON fields, emails (except example and noreply addresses), international phone numbers, internal hosts and private IPs are masked, and the counts are in the result. Secret formats (GitHub, AWS, OpenAI and similar tokens, private keys, JWTs) are never masked silently: the publish is refused. An SVG attachment is text: one that holds tokens or personal data is refused too. Screenshots are pixels and cannot be scrubbed: the e2e test runs on test or fixture data.
4. Publishes with `gh pr-artifact publish <PR URL> --name verification-report --body-file <scrubbed copy> --commit <head sha> --attach ...` (installing the extension with `gh extension install github/gh-pr-artifact` once if it is missing), reads the artifact list back, and fails on a result that does not show the head.
5. Records the result in `R/artifacts/proof-records.json` and mirrors `proof` into the PR's `pr-tracker.json` entry.

**Problems never stop the upload** (human decision, 2027-01-02: "proof should always be uploaded"). A validation problem (a `--type` that leaves out a needed one, a test that passes on the base, a missing section, no capture for the head, a checkout that is not at the head) is listed, one line each, in a **Proof problems** section near the top of the uploaded report, in the result's `problems` array and in `proof-records.json`; the result's `status` is `uploaded_with_problems` (a clean publish keeps `created`, `updated`, `restored` or `skipped`, has `problems: []` and no such section). An attachment that cannot be evidence or cannot be uploaded (missing, HTML, another file type, over the size or count limit) is left out and listed, and an image the upload does not carry shows as `image not uploaded`. `proof check` and the digest treat such a report as **present but not clean** (`state: ok`, `clean: false`, `problems`): it is not routed back by itself, and the human decides, because the PR approval is the proof approval. They read the problems from the run's `proof-records.json`, so a check from another run sees only that the report is there.

**What is still refused** (nothing is uploaded): secret-looking values left after scrubbing, an SVG that holds tokens or personal data, and what leaves nothing to publish to (a bad PR key or `--type`, a PR that is not open, no readable report file).

`proof check` is read-only and for watchers: it prints `{ pr, head, status, state, reason }`, plus `headSha` and `commitsSince` when the report of an earlier head is still valid, (`state`: `ok`, `route`, `wait`, `off`) and exits 0, 4 (missing or stale, the developer publishes) or 5 (the list could not be read, or artifacts are unavailable and `whenUnavailable` is `block`). Without a PR it checks every open PR of the run.

## Enforcement

- `watch-prs` and `pr-digest` read `gh pr-artifact list <n> --commit all --json number,name,commitOid,updatedAt` for each open PR (one call per poll, plus a compare when the report is for an earlier head, until the head has a valid report) and give the PR an item of kind `proof`: `proof-missing` (no report), `proof-stale` (the report is for an older head and a proven file changed since, see above) or `proof-comment` (artifacts unavailable, see below). A `proof` item is `ROUTE` to the developer once the checks have reported, and a PR with one is never `MERGE`. The `MERGE` evidence lists `proof: verification-report for <head>`, or for the earlier head with `still valid at <head>`.
- A list that cannot be read (network, rate limit) is `WAIT` ("proof: could not be read"), never `ROUTE` and never `MERGE`.
- The merge rules in `skills/build/reference/phases.md` and the delivery manager's **Mergeable now** list require the proof line.
- Runs that started before proof existed have no `proof` key in their frozen effective config: `proof.required` is off for them. `proof enable <run-id>` records `proof: { required: true }` in that run's effective config, with its provenance, when the human wants proof there too. It never turns anything off, and a run that already has a `proof` key is left as it is.

## Config

`proof` in the org config ([ORG-SETUP.md section 12](ORG-SETUP.md#12-proof-of-each-change-pull-request-artifacts)): `required` (default true), `artifactName`, `whenUnavailable` (`comment`, `block`, `skip`), `demoMarkers` (text that shows a demo or sample data mode; `[]` turns the check off), and per change type `types.ui.minAttachments` (Before and after parts with screenshots, at least 1) and `extraSections` for every type (`ui`, `api`, `script`, `ci`). `types.api.minRequests` is still accepted and ignored: test logs replace request lines.

## The feature preview

Pull request artifacts are a GitHub **public preview** and each account enables them once: **Feature preview > Pull Request Artifacts > Enable** (the account the run's `gh` uses). What is documented: Markdown or HTML artifacts; images (PNG, JPG, GIF, WebP, SVG) up to 10 MB and videos (MP4, MOV, WebM) up to 100 MB, at most 50 attachments per publish; publishing the same name again updates it; each version can be tied to a commit; it works with `GITHUB_TOKEN`; Enterprise Server uploads are not supported. **Not documented, so unknown:** retention, total storage limits and who can see an artifact of a private repository. Check them before relying on artifacts for audit evidence.

When artifacts cannot be used (the preview is off for the account, or the extension cannot be installed), `whenUnavailable` decides. `comment` (default): the developer's publish posts the report as a PR comment that starts with `<!-- brief2app-proof head=<sha> name=verification-report -->`, attachments stay in `R/artifacts/proof/<owner>__<repo>__<n>/<short sha>/`, and the digest accepts the marked comment for that head only while artifacts are unavailable. `block`: the PR stays `WAIT` with "for the human" until the preview is enabled. `skip`: no proof is asked for. The failure wording of a disabled preview is not documented; the command treats a 403 or 404 from the list as "preview off" and keeps the first line of gh's message in the result.

## Limits

- The digest checks that a report exists for the head, not what is in it; `proof publish` checks the content and lists what it finds, and the reviewer reads it before approving the PR.
- With `merge.requireApprovalOnHead` off, an approval given before a report was uploaded with problems still merges; the `MERGE` evidence says `not clean`. Anyone with write access can publish an artifact with that name by hand, and `capture.json` is a local file: the hashes stop a hand-typed or edited log in a `proof publish` run, not a person who edits the record itself.
- Carrying a report to a later head is by file name (see **A report stays valid across later commits**), and needs the run's `proof-records.json`.
- Personal data in a screenshot is not detected. The e2e test runs on test or fixture data only.
- Only the last lines of each side's output are kept (`--lines`); a long log shows its tail.

## Which type a change needs

`classifyFiles(files, { role, evalPaths })` (`lib/core/proof/proof-report.mjs`) decides, and `proof publish` lists a `--type` that leaves out a needed one as a problem. The **repo role** of the project profile comes first (ADR-040): `system-map.json` `repos[].role` is one of `api`, `ui`, `worker`, `library`, `client`, `infra`, `docs`, `other` (older free text such as "generated client" or "web app" is mapped to one; "mixed" or text that names both a UI and an API leaves the choice to path rules).

- **`ui` repo:** every code file is UI code, so queries, mocks, hooks and integration e2e need `ui` proof, not `api` and `script` proof. Test files and `scripts/`, `bin/`, `migrations/`, `ci/`, `tools/` files stay `script`. The same role makes `review-scope` set `uiChanged` for the UX review.
- **`api`, mixed or no profile:** path rules as before (a page, component or style file is `ui`; other code `api`; tests and script folders `script`).
- **Any role:** a file under the repo's `evalPaths` (globs in its `system-map.json` entry) needs `eval`.
- **No project profile** (a greenfield run): `repoInfo` falls back to `proof.repos.<repo>` of the run's effective config, with the same two keys (`role`, `evalPaths`). A repo that is in a profile never reads it; a repo in neither is classified by path rules alone. Example: `proof: { repos: { releasebook: { role: api, evalPaths: ['src/prompt/**'] } } }`. The effective config is frozen at `init-run`, so set it in the org config before the run starts.
- **Docs, CI and dependency manifests only:** `ci`.

`B2A proof check` and `proof publish` read the proof settings from the run's effective config through one function (`proofConfigOfRun`), so they never disagree about `required`, the artifact name or the demo markers.
