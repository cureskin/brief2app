# Changelog

## [0.43.1](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.43.0...brief2app--v0.43.1) (2027-01-02)


### Bug Fixes

* **proof:** repo role and eval paths without a profile, and a re-capture supersedes ([#155](https://github.com/flashsprintsolutions/brief2app/issues/155)) ([5b4977e](https://github.com/flashsprintsolutions/brief2app/commit/5b4977ecc49158b2928bbe80d3476c5a5dadd73c))

## [0.43.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.42.0...brief2app--v0.43.0) (2027-01-02)


### Features

* restructure the plugin into layers (core, policy, hosts, infra, cli) with a repo-role-driven eval proof type ([#153](https://github.com/flashsprintsolutions/brief2app/issues/153)) ([07aec36](https://github.com/flashsprintsolutions/brief2app/commit/07aec3616bc3ffa9456bef64f78e435f7fd55bfb))

## [0.42.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.41.0...brief2app--v0.42.0) (2027-01-01)


### Features

* **proof:** captured before/after side by side, no demo mode, PR approval is the proof approval ([#151](https://github.com/flashsprintsolutions/brief2app/issues/151)) ([845e11f](https://github.com/flashsprintsolutions/brief2app/commit/845e11fbaada1581ad4d1e2cd1d191422fb2e6b9))
* **proof:** human sign-off of the verification report, before/after section, proof enable ([#150](https://github.com/flashsprintsolutions/brief2app/issues/150)) ([10a4d73](https://github.com/flashsprintsolutions/brief2app/commit/10a4d7353f7f13a905eb0129fc08c0a6ed9f08e4))


### Bug Fixes

* **proof:** test files need script proof, and server components folders are not UI ([#152](https://github.com/flashsprintsolutions/brief2app/issues/152)) ([9d4ade4](https://github.com/flashsprintsolutions/brief2app/commit/9d4ade4f043677f831cb1c628e74d6d4431e195b))

## [0.41.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.40.1...brief2app--v0.41.0) (2027-01-01)


### Features

* **guard:** create a missing brief2app label before gh pr create ([#145](https://github.com/flashsprintsolutions/brief2app/issues/145)) ([17014c7](https://github.com/flashsprintsolutions/brief2app/commit/17014c75fa0481419633fd653984f1a55667c418))
* **proof:** add a script proof type for code with no HTTP surface ([#146](https://github.com/flashsprintsolutions/brief2app/issues/146)) ([d28ae35](https://github.com/flashsprintsolutions/brief2app/commit/d28ae356123cbe3f54955c1e3af206a953d886f1))


### Bug Fixes

* **proof:** read test counts with thousands separators ([#144](https://github.com/flashsprintsolutions/brief2app/issues/144)) ([13b6d67](https://github.com/flashsprintsolutions/brief2app/commit/13b6d67727cf5445b99637be2fe2e98e27a4097f))

## [0.40.1](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.40.0...brief2app--v0.40.1) (2026-12-31)


### Bug Fixes

* opencode companion identity and manifest-less uninstall, [#138](https://github.com/flashsprintsolutions/brief2app/issues/138) follow-ups ([#141](https://github.com/flashsprintsolutions/brief2app/issues/141)) ([f8cb43e](https://github.com/flashsprintsolutions/brief2app/commit/f8cb43ee86a9f321cc4bd80379c59b17d4cb5664))

## [0.40.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.39.0...brief2app--v0.40.0) (2026-12-31)


### Features

* label every brief2app pull request brief2app ([#139](https://github.com/flashsprintsolutions/brief2app/issues/139)) ([89ab041](https://github.com/flashsprintsolutions/brief2app/commit/89ab041a3f835b6a032c245ba8e037102cc53e30))


### Bug Fixes

* opencode upgrade, required companions and remembered org config ([#138](https://github.com/flashsprintsolutions/brief2app/issues/138)) ([81d9f02](https://github.com/flashsprintsolutions/brief2app/commit/81d9f02aa046162e6c8251faa568ac19ca2be8c5))

## [0.39.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.38.0...brief2app--v0.39.0) (2026-12-31)


### Features

* install and update brief2app with opencode's plugin manager ([#133](https://github.com/flashsprintsolutions/brief2app/issues/133)) ([5736e4d](https://github.com/flashsprintsolutions/brief2app/commit/5736e4d79f53f7ae4c5c13df23f91346d81cbf45))
* onboard a whole workspace, track repos and links, resume across Claude Code and opencode ([#134](https://github.com/flashsprintsolutions/brief2app/issues/134)) ([58587f1](https://github.com/flashsprintsolutions/brief2app/commit/58587f1ad304d178369bf10a731b72f079b5a7b4))


### Bug Fixes

* close the remaining lessons-guard bypasses and lesson merge cases from [#128](https://github.com/flashsprintsolutions/brief2app/issues/128) review ([#135](https://github.com/flashsprintsolutions/brief2app/issues/135)) ([15b623a](https://github.com/flashsprintsolutions/brief2app/commit/15b623a72530482d9a6b9673de6293d21cb283dc))

## [0.38.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.37.0...brief2app--v0.38.0) (2026-12-31)


### Features

* **agents:** migration developer profile and lessons developer agents keep from reviews ([#128](https://github.com/flashsprintsolutions/brief2app/issues/128)) ([b122644](https://github.com/flashsprintsolutions/brief2app/commit/b12264468be131a664bc9a4d71086ee6018e5884))
* one project folder for Claude Code and opencode, with versioned setup migrations ([#129](https://github.com/flashsprintsolutions/brief2app/issues/129)) ([42380c7](https://github.com/flashsprintsolutions/brief2app/commit/42380c774e6490ae191baf5d437115838f01a2c4))
* update generated profiles that record no plugin version, with migration 002 ([#131](https://github.com/flashsprintsolutions/brief2app/issues/131)) ([8b50b6f](https://github.com/flashsprintsolutions/brief2app/commit/8b50b6f0e3b8b955c3c2f0909be99a8a1858882d))


### Bug Fixes

* reply in review threads on plugin PRs, readable bot thread titles, fetch in the worktree ([#132](https://github.com/flashsprintsolutions/brief2app/issues/132)) ([9746f7c](https://github.com/flashsprintsolutions/brief2app/commit/9746f7c0389b034ff120e9d97f23c1da016e1ae6))

## [0.37.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.36.0...brief2app--v0.37.0) (2026-12-31)


### Features

* detect and refresh generated agents and skills after a plugin update ([#127](https://github.com/flashsprintsolutions/brief2app/issues/127)) ([9165d02](https://github.com/flashsprintsolutions/brief2app/commit/9165d0296d0ce8b7f1d71031edf3971214f81b36))
* developers publish proof of their change as a pull request artifact ([#126](https://github.com/flashsprintsolutions/brief2app/issues/126)) ([ed7f442](https://github.com/flashsprintsolutions/brief2app/commit/ed7f442f035aec628851d2ba24c87a42da0b87ad))
* run brief2app on opencode as well as Claude Code ([#123](https://github.com/flashsprintsolutions/brief2app/issues/123)) ([0c917f5](https://github.com/flashsprintsolutions/brief2app/commit/0c917f5b5b0839c0a6d518a17c9c6e7b5d120d36))

## [0.36.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.35.0...brief2app--v0.36.0) (2026-12-30)


### Features

* **onboard:** preflight for engines and companion plugins; the same init command resumes ([#121](https://github.com/flashsprintsolutions/brief2app/issues/121)) ([73f8b11](https://github.com/flashsprintsolutions/brief2app/commit/73f8b11c73bd4152b9a69470a1fb72685529a003))

## [0.35.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.34.0...brief2app--v0.35.0) (2026-12-29)


### Features

* add the fix-the-root-cause coding standard to developer and reviewer profiles ([#119](https://github.com/flashsprintsolutions/brief2app/issues/119)) ([7e2371f](https://github.com/flashsprintsolutions/brief2app/commit/7e2371fc268bc2c4b3551b258ea8985190fb3b77))

## [0.34.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.33.0...brief2app--v0.34.0) (2026-12-29)


### Features

* recommend ponytail and superpowers skills as companion plugins ([#116](https://github.com/flashsprintsolutions/brief2app/issues/116)) ([5dbab7e](https://github.com/flashsprintsolutions/brief2app/commit/5dbab7e6854fa82674984f09e1e6ce75cf79df56))


### Bug Fixes

* a review thread is done only when resolved, and add resolve-thread ([#118](https://github.com/flashsprintsolutions/brief2app/issues/118)) ([2ec7598](https://github.com/flashsprintsolutions/brief2app/commit/2ec75980e229b0c6bc83ef115ad69f26b7f80f26))

## [0.33.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.32.0...brief2app--v0.33.0) (2026-12-28)


### Features

* **pr:** require a reply in each review thread before a fix round is done ([#113](https://github.com/flashsprintsolutions/brief2app/issues/113)) ([f366620](https://github.com/flashsprintsolutions/brief2app/commit/f3666206a664e9789557f2358036e6a858760c57))


### Bug Fixes

* **guard:** refuse gh placeholders and brace expansion in writes; digest counts only thread replies ([#115](https://github.com/flashsprintsolutions/brief2app/issues/115)) ([f185342](https://github.com/flashsprintsolutions/brief2app/commit/f185342cb10d5a443e5824a915eaa3c82576f5f0))

## [0.32.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.31.0...brief2app--v0.32.0) (2026-12-28)


### Features

* **engines:** the plugin installs and updates its code-graph engines at pinned, integrity-checked versions ([#109](https://github.com/flashsprintsolutions/brief2app/issues/109)) ([da163d7](https://github.com/flashsprintsolutions/brief2app/commit/da163d700fb6ddd68fb40402c29a0e104f30a0b1))
* **qa,retro:** QA runs the affected set from nx/jest/vitest and reads CI for full suites; retro proposals cite measured cost data ([#108](https://github.com/flashsprintsolutions/brief2app/issues/108)) ([71bbbd9](https://github.com/flashsprintsolutions/brief2app/commit/71bbbd95c107d65a5ac19f710b0f8a90aeb464fd))


### Bug Fixes

* **guard:** allow gh label create and edit on the run's repos ([#111](https://github.com/flashsprintsolutions/brief2app/issues/111)) ([a39c0be](https://github.com/flashsprintsolutions/brief2app/commit/a39c0be93949924fa54cbf3d817540c487d3bbbf))
* **watch-prs:** exit at start when a PR already needs action ([#110](https://github.com/flashsprintsolutions/brief2app/issues/110)) ([2b85714](https://github.com/flashsprintsolutions/brief2app/commit/2b85714ad18232cdc34256e0e8c8fdc50bc42d23))

## [0.31.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.30.0...brief2app--v0.31.0) (2026-12-28)


### Features

* **cost:** neutral cost interface with a Claude OpenTelemetry adapter tagged run/phase/task; model tiers by role ([#105](https://github.com/flashsprintsolutions/brief2app/issues/105)) ([203f776](https://github.com/flashsprintsolutions/brief2app/commit/203f776d9a3f7ed8584702c1cb8a4c309868e52a))
* **onboard:** optional code-graph engines (codebase-memory-mcp for the system map, codegraph for impact) behind the existing scripts, with a per-engine report ([#106](https://github.com/flashsprintsolutions/brief2app/issues/106)) ([6a8e6bf](https://github.com/flashsprintsolutions/brief2app/commit/6a8e6bf8dbbf754db97bd46e6101db65b596debc))
* **security:** CI scanner workflow template and a SARIF-to-controls mapper for domain reviewers ([#104](https://github.com/flashsprintsolutions/brief2app/issues/104)) ([467c0f2](https://github.com/flashsprintsolutions/brief2app/commit/467c0f2480e4514f590624a48bc083e5a28f0b46))


### Bug Fixes

* **git-guard:** refuse git -c only inside the run's repos ([#103](https://github.com/flashsprintsolutions/brief2app/issues/103)) ([afa4a29](https://github.com/flashsprintsolutions/brief2app/commit/afa4a29eac9565cce723bb2f41bbf8c7cc769c66))

## [0.30.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.29.0...brief2app--v0.30.0) (2026-12-28)


### Features

* **compliance:** framework applicability from feature facts, SCF control lookup with org overlay, glob/import routing that skips unmatched domains ([#101](https://github.com/flashsprintsolutions/brief2app/issues/101)) ([63e5f26](https://github.com/flashsprintsolutions/brief2app/commit/63e5f26e83d82d913f400b6f028d2f565fc4910a))
* **delivery:** one GraphQL query per PR, state hash and a built-in digest; Sonar from GitHub checks ([#100](https://github.com/flashsprintsolutions/brief2app/issues/100)) ([3074cdf](https://github.com/flashsprintsolutions/brief2app/commit/3074cdf5297c6cb2e1b3e220c708ade3cac05ffb))


### Bug Fixes

* developers never pattern-kill; multi-port reservation; run-local CLI wrapper and live-agent registry for the delivery manager; TPM needs no shell ([#98](https://github.com/flashsprintsolutions/brief2app/issues/98)) ([d32a636](https://github.com/flashsprintsolutions/brief2app/commit/d32a636c3f050e7f9007b16581a8b3701acd10e2))

## [0.29.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.28.0...brief2app--v0.29.0) (2026-12-27)


### Features

* **onboard:** onboarding and change impact for existing projects ([#96](https://github.com/flashsprintsolutions/brief2app/issues/96)) ([3494c4c](https://github.com/flashsprintsolutions/brief2app/commit/3494c4c543aba161b208af4dca480b54bba86327))

## [0.28.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.27.2...brief2app--v0.28.0) (2026-12-26)


### Features

* **compliance:** compliance officer and per-framework compliance agents ([#93](https://github.com/flashsprintsolutions/brief2app/issues/93)) ([1421718](https://github.com/flashsprintsolutions/brief2app/commit/1421718c6a28d630c1ade986210b9ba36e1f6e5e))
* **compliance:** framework catalogue, shared control library and domain agents ([#95](https://github.com/flashsprintsolutions/brief2app/issues/95)) ([037d9df](https://github.com/flashsprintsolutions/brief2app/commit/037d9dfc6a5436b6b78db6d11b58b57693ce5f64))

## [0.27.2](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.27.1...brief2app--v0.27.2) (2026-12-24)


### Bug Fixes

* brief2app port reads a hand-kept flat ports.json ([#91](https://github.com/flashsprintsolutions/brief2app/issues/91)) ([3b7467d](https://github.com/flashsprintsolutions/brief2app/commit/3b7467dbd9941252d4b9fe6a67f3dba5d958bea4))

## [0.27.1](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.27.0...brief2app--v0.27.1) (2026-12-23)


### Bug Fixes

* bind and gate ux-reviewer findings, detect template changes, clear stale UX findings ([#88](https://github.com/flashsprintsolutions/brief2app/issues/88)) ([d470436](https://github.com/flashsprintsolutions/brief2app/commit/d470436517d280687bc07dbfb9d745aea72c4c92))
* developers check in batches and never sleep-wait; guard denies blind sleeps ([#90](https://github.com/flashsprintsolutions/brief2app/issues/90)) ([a20b594](https://github.com/flashsprintsolutions/brief2app/commit/a20b594725d6308a9c24e374631dfd3da201009b))

## [0.27.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.26.4...brief2app--v0.27.0) (2026-12-22)


### Features

* add ux-reviewer agent that checks UI design logic ([#86](https://github.com/flashsprintsolutions/brief2app/issues/86)) ([b17c041](https://github.com/flashsprintsolutions/brief2app/commit/b17c04171af9b0d2a93247259c257de0eef474e0))

## [0.26.4](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.26.3...brief2app--v0.26.4) (2026-12-22)


### Bug Fixes

* reply targets for bot findings, date-dependent tests, release order and migration checks ([#84](https://github.com/flashsprintsolutions/brief2app/issues/84)) ([8a6d70b](https://github.com/flashsprintsolutions/brief2app/commit/8a6d70b33cf361526cbc4debd0d78c5365ffe9a7))

## [0.26.3](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.26.2...brief2app--v0.26.3) (2026-12-16)


### Bug Fixes

* guard reply and HEAD push messages, review-thread ids, eval and CI triage guidance ([#82](https://github.com/flashsprintsolutions/brief2app/issues/82)) ([714e5cf](https://github.com/flashsprintsolutions/brief2app/commit/714e5cf8eb8bbf2e5ad213887f74a3b9a7e858f1))

## [0.26.2](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.26.1...brief2app--v0.26.2) (2026-12-15)


### Bug Fixes

* **guard:** do not flag a bare JWT header in a token assignment as a secret ([#80](https://github.com/flashsprintsolutions/brief2app/issues/80)) ([fdd0260](https://github.com/flashsprintsolutions/brief2app/commit/fdd0260bd5b8b6846a6a81036edd6e9b82ca7bff))

## [0.26.1](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.26.0...brief2app--v0.26.1) (2026-12-14)


### Bug Fixes

* **agents:** set test levels and fail CI on flaky tests ([#78](https://github.com/flashsprintsolutions/brief2app/issues/78)) ([7a89ec0](https://github.com/flashsprintsolutions/brief2app/commit/7a89ec080df2199ce25c42a8eaec39e7495b64c1))

## [0.26.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.25.0...brief2app--v0.26.0) (2026-12-08)


### Features

* orchestrator reruns infra flakes itself and opens a root-cause fix for every flake ([#76](https://github.com/flashsprintsolutions/brief2app/issues/76)) ([41e4461](https://github.com/flashsprintsolutions/brief2app/commit/41e4461fe73065896a2c4d9023310bb47e6b51b8))

## [0.25.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.24.1...brief2app--v0.25.0) (2026-12-08)


### Features

* integration options at the gates, deep-linked setup steps, CI triage by failing step ([#74](https://github.com/flashsprintsolutions/brief2app/issues/74)) ([3a2ac2d](https://github.com/flashsprintsolutions/brief2app/commit/3a2ac2d61e921100d1fdd96600ad94f4d20b8f76))

## [0.24.1](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.24.0...brief2app--v0.24.1) (2026-12-08)


### Bug Fixes

* **delivery:** PR work first is pick order, never idle; one developer per PR in parallel ([#72](https://github.com/flashsprintsolutions/brief2app/issues/72)) ([dde3a3f](https://github.com/flashsprintsolutions/brief2app/commit/dde3a3ffb94b5ca7c49cfc15c932cf4f8431032f))

## [0.24.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.23.0...brief2app--v0.24.0) (2026-12-08)


### Features

* script lessons from the live run; merge.requireApprovalOnHead (default false) ([#70](https://github.com/flashsprintsolutions/brief2app/issues/70)) ([700898d](https://github.com/flashsprintsolutions/brief2app/commit/700898ddf93e9ac6063ec4dca63b1c1d56352141))

## [0.23.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.22.1...brief2app--v0.23.0) (2026-12-08)


### Features

* foreground commands, stall detection, deterministic run scripts, orchestrator merges ([#68](https://github.com/flashsprintsolutions/brief2app/issues/68)) ([af94e9e](https://github.com/flashsprintsolutions/brief2app/commit/af94e9e64deebcf41881fa63b6889c7848ee2524))

## [0.22.1](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.22.0...brief2app--v0.22.1) (2026-12-07)


### Bug Fixes

* **guard:** allow gh pr edit/comment on the run's own improve/* PRs in the improvement target ([#66](https://github.com/flashsprintsolutions/brief2app/issues/66)) ([d70e3c5](https://github.com/flashsprintsolutions/brief2app/commit/d70e3c54f08d94af682c66ab4047eaa422ab1145))
* **planning:** one feature is one PR per repo ([#65](https://github.com/flashsprintsolutions/brief2app/issues/65)) ([f56bfb2](https://github.com/flashsprintsolutions/brief2app/commit/f56bfb203f43e17e22028966f6c46faddfef5496))

## [0.22.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.21.0...brief2app--v0.22.0) (2026-12-06)


### Features

* allow all local git commands; keep push, remote/config redirect and object-store guards ([#61](https://github.com/flashsprintsolutions/brief2app/issues/61)) ([b236cd9](https://github.com/flashsprintsolutions/brief2app/commit/b236cd9dff2d7868d8551ddbcb350fe0319d6ab3))
* developers run affected lint and tests locally; CI runs the full suites ([#64](https://github.com/flashsprintsolutions/brief2app/issues/64)) ([4f05882](https://github.com/flashsprintsolutions/brief2app/commit/4f05882d5e0866b24de23ca685d8393e1b116e48))
* no-LLM PR watcher, delivery-manager absorbs the PR check, short plan tasks ([#62](https://github.com/flashsprintsolutions/brief2app/issues/62)) ([1a41af3](https://github.com/flashsprintsolutions/brief2app/commit/1a41af32072fb72346604f9fab6f81e890653f33))

## [0.21.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.20.1...brief2app--v0.21.0) (2026-12-06)


### Features

* split coordinator into technical-program-manager and delivery-manager; cheaper fix rounds ([#60](https://github.com/flashsprintsolutions/brief2app/issues/60)) ([6849627](https://github.com/flashsprintsolutions/brief2app/commit/6849627dd1a8d1fc63e5163e221d5417e9f05ad5))


### Bug Fixes

* detect stalled developers and forbid hand-written wait loops ([#58](https://github.com/flashsprintsolutions/brief2app/issues/58)) ([a195df7](https://github.com/flashsprintsolutions/brief2app/commit/a195df7ef30fb132fa9454d08928f84caa289f97))

## [0.20.1](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.20.0...brief2app--v0.20.1) (2026-12-05)


### Bug Fixes

* allow git stash push/pop/apply/list/show in git-guard; drop, clear and branch stay denied ([#56](https://github.com/flashsprintsolutions/brief2app/issues/56)) ([a346d29](https://github.com/flashsprintsolutions/brief2app/commit/a346d29c573ce85bf500f17cbc596f7788a4635f))

## [0.20.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.19.0...brief2app--v0.20.0) (2026-12-05)


### Features

* reserve a dev/e2e server port per task in the run ([#51](https://github.com/flashsprintsolutions/brief2app/issues/51)) ([3c7cce6](https://github.com/flashsprintsolutions/brief2app/commit/3c7cce686ce3564309d9b5e0ee18688c7bdf4757))


### Bug Fixes

* detect PR conflicts early; developers merge the default branch before every push ([#55](https://github.com/flashsprintsolutions/brief2app/issues/55)) ([4c884e0](https://github.com/flashsprintsolutions/brief2app/commit/4c884e042215eaf13bdf276c4afbf5f98fd993b3))
* developers stop their background work; the steward reminds them, the orchestrator stops what is left ([#54](https://github.com/flashsprintsolutions/brief2app/issues/54)) ([e81afee](https://github.com/flashsprintsolutions/brief2app/commit/e81afee6a7bc1ec96b918e261cf0278b79f25390))
* steward lists a PR as ready only when it is safe to merge ([#53](https://github.com/flashsprintsolutions/brief2app/issues/53)) ([1f652bc](https://github.com/flashsprintsolutions/brief2app/commit/1f652bce40a415404ce8a5fc1274a2603e1d89a7))

## [0.19.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.18.0...brief2app--v0.19.0) (2026-12-04)


### Features

* **build:** scale developers up below 80% CPU and down above 90% ([#46](https://github.com/flashsprintsolutions/brief2app/issues/46)) ([cd57c3e](https://github.com/flashsprintsolutions/brief2app/commit/cd57c3eb7c65aa302428cb0e5ba6841b681170ce))


### Bug Fixes

* **developer:** run dev and e2e servers on a per-task port ([#49](https://github.com/flashsprintsolutions/brief2app/issues/49)) ([1a87a7d](https://github.com/flashsprintsolutions/brief2app/commit/1a87a7dbcfc56882204da5ee3f82ffc333276c40))
* **developer:** run evals locally before AI pushes; never touch the shared git store ([#48](https://github.com/flashsprintsolutions/brief2app/issues/48)) ([8fd4700](https://github.com/flashsprintsolutions/brief2app/commit/8fd4700fd2c0b9c68e14d14844d76b84da1a74c5))
* **hooks:** git-guard follows cd before git push ([#50](https://github.com/flashsprintsolutions/brief2app/issues/50)) ([6a5bde3](https://github.com/flashsprintsolutions/brief2app/commit/6a5bde357b9d1677fbcba4445ea7ce5fba434fab))

## [0.18.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.17.0...brief2app--v0.18.0) (2026-12-04)


### Features

* **build:** adaptive developer parallelism from CPU and memory load ([#42](https://github.com/flashsprintsolutions/brief2app/issues/42)) ([39eb484](https://github.com/flashsprintsolutions/brief2app/commit/39eb48468eb7eb107e777d83217b5ad8bb9cf8d4))
* **build:** steward watches each PR continuously until CI completes, then on backoff ([#44](https://github.com/flashsprintsolutions/brief2app/issues/44)) ([92224eb](https://github.com/flashsprintsolutions/brief2app/commit/92224ebb4bf334864b64710fb182b548222a32ac))


### Bug Fixes

* **build:** developers hand off once the PR is open and never watch CI ([#43](https://github.com/flashsprintsolutions/brief2app/issues/43)) ([6eed83c](https://github.com/flashsprintsolutions/brief2app/commit/6eed83cc64345fb956085e607e08002d3db455e9))

## [0.17.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.16.0...brief2app--v0.17.0) (2026-12-04)


### Features

* **build:** PR steward on an exponential backoff ([#40](https://github.com/flashsprintsolutions/brief2app/issues/40)) ([81dffe4](https://github.com/flashsprintsolutions/brief2app/commit/81dffe470272b937c1733ee1f868204adf93d1c0))

## [0.16.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.15.0...brief2app--v0.16.0) (2026-12-04)


### Features

* **agents:** nested CLAUDE.md per folder and the org coding standard ([#38](https://github.com/flashsprintsolutions/brief2app/issues/38)) ([bb84c46](https://github.com/flashsprintsolutions/brief2app/commit/bb84c463237dd35cc11f5ddaa245b6f4f748dfd3))

## [0.15.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.14.0...brief2app--v0.15.0) (2026-12-04)


### Features

* **build:** per-repo developer agents; never run roles as general-purpose ([#36](https://github.com/flashsprintsolutions/brief2app/issues/36)) ([9526fc9](https://github.com/flashsprintsolutions/brief2app/commit/9526fc96847c7bfe76a8dadc10616c5657cf34fa))

## [0.14.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.13.1...brief2app--v0.14.0) (2026-12-04)


### Features

* **continuous:** run independent tasks in parallel, also in the same repo ([#34](https://github.com/flashsprintsolutions/brief2app/issues/34)) ([90096f8](https://github.com/flashsprintsolutions/brief2app/commit/90096f8767160ca8c3599fb6a4301a3411ffd459))

## [0.13.1](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.13.0...brief2app--v0.13.1) (2026-12-04)


### Bug Fixes

* **budget:** release the unlimited-by-default budget instructions ([#32](https://github.com/flashsprintsolutions/brief2app/issues/32)) ([a692254](https://github.com/flashsprintsolutions/brief2app/commit/a6922542a69fc642559fadafe4cc4ac112690f5b))

## [0.13.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.12.0...brief2app--v0.13.0) (2026-12-04)


### Features

* lessons from the first production release (guard, first admin, release checklist) ([#29](https://github.com/flashsprintsolutions/brief2app/issues/29)) ([a5db431](https://github.com/flashsprintsolutions/brief2app/commit/a5db431d062ae46058c503ec0c26a9373aa0ef1f))

## [0.12.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.11.0...brief2app--v0.12.0) (2026-12-04)


### Features

* **pr-steward:** track agent PRs in a file, check every 6h, report merges ([#27](https://github.com/flashsprintsolutions/brief2app/issues/27)) ([81d565b](https://github.com/flashsprintsolutions/brief2app/commit/81d565b25c9e688cd3a3880fd553cc48820e7895))

## [0.11.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.10.0...brief2app--v0.11.0) (2026-12-04)


### Features

* **build:** continuous delivery flow with coordinator and PR steward ([#25](https://github.com/flashsprintsolutions/brief2app/issues/25)) ([5106789](https://github.com/flashsprintsolutions/brief2app/commit/5106789a597f249fbdac0e9169af691a62349d9e))

## [0.10.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.9.0...brief2app--v0.10.0) (2026-12-04)


### Features

* **git-guard:** allow gh run rerun on workspace repos ([#23](https://github.com/flashsprintsolutions/brief2app/issues/23)) ([5ed3ff9](https://github.com/flashsprintsolutions/brief2app/commit/5ed3ff9072d70fd1bac5585da2a7cc9f5194eed4))

## [0.9.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.8.0...brief2app--v0.9.0) (2026-12-04)


### Features

* **git-guard:** allow creating (never moving or deleting) branches on workspace repos via gh api ([#21](https://github.com/flashsprintsolutions/brief2app/issues/21)) ([c91defa](https://github.com/flashsprintsolutions/brief2app/commit/c91defac067afad17c8a7b0c2b256474e6cf00ac))
* reference patterns first, review fixes and CI-reading guard allowances ([#20](https://github.com/flashsprintsolutions/brief2app/issues/20)) ([90f60fd](https://github.com/flashsprintsolutions/brief2app/commit/90f60fd631ee16b117c0172374b76f2054cdea9c))

## [0.8.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.7.0...brief2app--v0.8.0) (2026-12-03)


### Features

* **git-guard:** allow comment replies and worktree-add-then-push ([#18](https://github.com/flashsprintsolutions/brief2app/issues/18)) ([3908d5e](https://github.com/flashsprintsolutions/brief2app/commit/3908d5e59ced6cb34be9236bc0069584679218db))

## [0.7.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.6.1...brief2app--v0.7.0) (2026-12-03)


### Features

* **git-guard:** allow gh pr close and improve/* pushes during a run ([#16](https://github.com/flashsprintsolutions/brief2app/issues/16)) ([9753243](https://github.com/flashsprintsolutions/brief2app/commit/975324334cb5956c166383ae8b0cac62983d59b4))

## [0.6.1](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.6.0...brief2app--v0.6.1) (2026-12-03)


### Bug Fixes

* **git-guard:** allowlist git pull instead of a denylist ([#14](https://github.com/flashsprintsolutions/brief2app/issues/14)) ([6865f56](https://github.com/flashsprintsolutions/brief2app/commit/6865f563bf158bd0f53391c12456be358c3b36fb))

## [0.6.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.5.0...brief2app--v0.6.0) (2026-12-03)


### Features

* **git-guard:** allow fast-forward-only git pull ([#12](https://github.com/flashsprintsolutions/brief2app/issues/12)) ([bae0454](https://github.com/flashsprintsolutions/brief2app/commit/bae04548ed9bae3a27a446e4974c837111c1a9bd))

## [0.5.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.4.0...brief2app--v0.5.0) (2026-12-03)


### Features

* agent and pipeline improvements from a real build run ([#10](https://github.com/flashsprintsolutions/brief2app/issues/10)) ([9e1927e](https://github.com/flashsprintsolutions/brief2app/commit/9e1927ec795973f5e2cc6911c5c5318d4f07e649))

## [0.4.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.3.0...brief2app--v0.4.0) (2026-12-03)


### Features

* agent and pipeline improvements from a real build run ([#8](https://github.com/flashsprintsolutions/brief2app/issues/8)) ([3bc01d7](https://github.com/flashsprintsolutions/brief2app/commit/3bc01d7645673a2329be9e02c2f266623456d2b1))

## [0.3.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.2.0...brief2app--v0.3.0) (2026-12-02)


### Features

* **config:** extends accepts a list; relative refs resolve against remote parents ([#6](https://github.com/flashsprintsolutions/brief2app/issues/6)) ([d02b900](https://github.com/flashsprintsolutions/brief2app/commit/d02b9004fe3ce385cf49728574c7d5694cb55179))

## [0.2.0](https://github.com/flashsprintsolutions/brief2app/compare/brief2app--v0.1.0...brief2app--v0.2.0) (2026-12-02)


### Features

* brief2app plugin with CI, evals and release pipeline ([#1](https://github.com/flashsprintsolutions/brief2app/issues/1)) ([c76568d](https://github.com/flashsprintsolutions/brief2app/commit/c76568d54a593ddac5dd51204836d6a3d1cdd6e2))

## 0.1.0 (2026-12-02)

### Features

* Initial release: orchestrator skill (`/brief2app:build`) with five human gates, 16 agent profiles,
  requirement-gap discovery, org config resolver with provenance, policy/git/artifact/budget hooks,
  self-improvement loop, CI and release automation.
