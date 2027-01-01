import { pluginVersion } from '../../core/setup/deps.mjs';

export const run = async () => {
  process.stdout.write(`brief2app ${pluginVersion()}
Usage: node bin/brief2app.mjs <command> [...]
  init-run --brief <file> [--org-config <ref>] [--headless] [--project <name> [--profile-dir <dir>] [--fetch]]   (--project: existing-project mode; needs an approved, current profile)
  onboard preflight [--project <name>]   (before onboarding: engines and companion plugins to install first)
  onboard init --project <name> --repos a,b [--profile-dir <dir>] [--restart|--refresh [--fetch]|--recheck]   (onboard an existing project; the same command resumes)
  onboard init --project <name> --all [--exclude a,b]   (every git repo side by side in the workspace)   onboard init --project <name> --add a,b | --add-new [--exclude a,b]   onboard add <project> <repo>...   (add repos later)
  onboard links|org-config <project>   (the repo links, and the proposal for the org config's projects.<name>.repos and links)
  onboard status|next|compliance|agents|gate|stale <project>   onboard check <project> [--step <step>]   onboard step <project> <step> <status>   onboard record-repo|smoke <project> <repo>
  onboard snapshot <project> [<repo>...] [--fetch|--remove]   onboard facts <project> [<repo>...] | --dir <repo folder>   onboard system-index <project>   (script-first onboarding: pinned snapshots, repo facts, dependency index)
  onboard approve <project> [--decision approve|approve_with_changes|reject] [--steps read-repos,system-map] [--comment ...]   onboard convention <project> <repo> <file> [--new]
  request-size <runId> bug|small|large|refactor [--reason ...]   impact check <runId>   impact diff <runId> --base <ref> --branch <ref> [--repo <dir>]   human-prs <runId>
  impact analyze [<runId>] [--base <ref> --head <ref>] [--seed <file>] [--profile-dir <dir>] [--out <file>] [--engine-report <file>]   (deterministic impact chain: diff, breaking spec diff, client methods, call sites, nx affected, related tests, flows)
  engines install [--engine <id>] [--check]   engines status [--repo <path>]   engines outdated   (code-graph engines: install the pinned versions into the plugin data dir, integrity-checked; what runs; newer upstream releases for a pin bump)
  engines report <runId> | --project <name> | --file <f>   (per-engine report of added, confirmed and contradicted items, time and cost)
  adr index|check <dir>   adr for-files --dir <dir> [--repo <name>] <file or glob>...   (MADR 4.0 ADRs with paths; which decisions govern these files)
  resume <runId> [--force-unlock]      next <runId>      status [runId]      finish <runId>
  step <runId> <step> <pending|running|done|failed|skipped> [--error msg]
  record-artifact <runId> <name> <relPath> [--depends-on a,b] [--schema x.schema.json]
  validate <schema> <file>
  gaps normalize|list <runId>          gaps apply <runId> --accept GAP-001,.. --reject GAP-002,..
  plan check|render <runId>            plan batches <runId> <phaseId>
  gate <runId> <G1..G5> [--phase P1] [--headless]   approve <runId> --gate G2 [--phase P1] [--decision ...] [--comment ...] [--sha256 <digest shown by gate>]
  budget status|raise <runId>   budget record <runId> --role R --model M --in N --out N [--phase P] [--task T] [--agent-id A] [--cache-read N] [--cache-write N] [--usd X]
  affected <runId> --repo <dir> [--base <ref>] [--head <ref>] [--pr <owner/repo#n>] [--out <file>]   (changed files, shared-code check, nx affected projects, jest/vitest related tests and the commands to run; --pr adds the head's CI check runs)
  retro inputs <runId>   retro check <runId>   (retro-inputs.json: metrics from cost-report.json and engine-report.json, engine entries with trends, draft engine proposals | stamp and check retro.json's cited metrics)
  cost report <runId>   (writes artifacts/cost-report.json: USD and tokens by role, phase, task and model, cache-read share, cost per merged PR, watcher wakes, agent runs per role)
  telemetry env <runId> [--phase P] [--task T] [--role R] [--shell]   (OTel export env for a spawned agent, tagged b2a.run/phase/task/role; {} when telemetry is off or unsupported; never prints the headers value)
  models <runId> [--role R [--phase P]]   (model per role from agents.models, agents.tiers and the profile; with --role also the spend left and the headless launch flags)
  parallelism <runId> --running N      (adaptive developer count from CPU and memory)
  review-scope <runId> --phase P1 --base <ref> --branch <ref> [--repo <dir>]   (changed files and UI flag for parallel-review; resets ux and compliance findings)
  compliance scf fetch [--run <runId>] [--release <r>]   (download the pinned Secure Controls Framework release into the plugin data dir; checks its sha256)
  compliance scf lookup <framework|control|SCF id> [--run <runId>] [--release <r>] [--all]   (SCF ids, titles and mapping references, unmodified and attributed; --run applies the org overlay)
  compliance applicability <runId>   (which frameworks apply, from the profile's facts and defaults/compliance/applicability.yaml; writes compliance-applicability.json)
  compliance check|scope|agents|evidence <runId>   (plan checks and excluded controls | re-evaluate compliance-scope.json from the profile | also write the compliance-<domain> agents | render compliance-evidence-<framework>.md from the results)
  compliance route <runId> --base <ref> --branch <ref> [--repo <dir>] [--phase <P> --task <id>]   (which compliance domain agents review a PR and which are skipped, by path, glob, import, keyword and scanner-only rules; with --phase/--task writes phase-<P>/compliance-route-<task>.json for G3)
  port <runId> <taskId> [--name api --name e2e] [--avoid 4200,4201] [--release]   (reserve dev/e2e server ports for a task, one per --name)
  watch-prs <runId> [--interval-sec 120] [--max-minutes 360]   (read-only PR poller: exits 0 when the digest gains a MERGE/ROUTE/RERUN/CLOSED/MERGED line or already has one at start (reason actionable-at-start), a new stall or idle, 8 on timeout)
  pr-digest <runId> [--json]           (one read-only poll of the open PRs (merged/closed tracker entries listed without a gh call): a verdict line per tracked PR, its items, NEXT_MERGE; writes artifacts/pr-digest.json)
  proof enable <runId>   (a run frozen before proof existed: record proof.required in its effective config, with its provenance; never turns anything off)   proof capture <runId> <owner/repo#n> --test "<command>" --worktree <head worktree> [--base <ref>] [--screenshots <dir>] [--title "<part>"] [--evidence-test <file> --into <path>] [--no-behaviour-change] [--setup "<ui setup>"] [--fault "<browser-side fault>"]   (runs the test on a temporary base worktree and on the head, records commit, exit, duration, output tail and new screenshots with sha256 in artifacts/proof/<owner>__<repo>__<n>/capture.json; proof publish renders the Before and after from it)   proof template --type ui,api,script,ci | proof install | proof publish <runId> <owner/repo#n> --report <md> --type ui,api,script,ci [--attach <file>]... [--repo <worktree>]   (a verification-report pull request artifact for the PR head: validated for the change type, scrubbed, published with gh pr-artifact, recorded in proof-records.json)   proof check <runId> [<owner/repo#n>] [--head <sha>]   (read-only: is there a report for the head? exit 4 missing or stale, 5 unavailable or unreadable)
  pr-threads <runId> <owner/repo#n>    (read-only GraphQL: every review thread of the PR, all pages; a thread is done only when resolved; prints {pr, checkedAt, complete, open, resolved, replyOrResolve, wait, unresolved: [{id, threadId, path, line, author, title, outdated, lastId, lastAuthor, lastText, action: reply_or_resolve|wait}], unanswered: <the reply_or_resolve ones>}, writes artifacts/pr-threads/<owner>__<repo>__<n>.json; exits 2 while any thread is unresolved or not every page was read)
  resolve-thread <runId> <owner/repo#n> <threadId|rootCommentId> --reason "<accepted: ...>"    (resolves one review thread of a tracked PR, or of an improve/* PR on the improvement target, after the reviewer accepted the change: refused when the thread is resolved or its last comment is ours; logged to logs/orchestrator.jsonl)
  sarif fetch <runId> --pr <owner/repo#n> [--workflow security-scan.yml]   (read-only gh: the b2a-sarif-* artifacts of the PR head's scan run)
  sarif map <runId> --task <id> --sarif <dir> [--phase <P>] [--base <ref> --head <ref>] [--repo <dir>]   (findings with controls, domain and SCF ids; hunks holding finding lines)
  agents-health <runId> [--stale-minutes 30] [--within-hours 6]   (flagged subagents only: idle, polling loops, open background shells, registered agents of unknown liveness)
  agents start <runId> <taskId> --agent-id <id> --role <r> [--lane --phase --worktree] | agents stop <runId> --agent-id <id> | agents list <runId>   (registry of running agents, agents-running.json)
  agents status [<runId>] [--global]   agents refresh [<runId>] [--dry-run] [--force] [--prune] [--global]   (generated agents, skills and commands against the plugin: up-to-date, stale, update-required (no plugin version), hand-edited, orphaned; refresh regenerates the stale and update-required ones, a .new beside a hand-edited one; ADR-034, ADR-036)
  agents write-developer <runId> --repo <repo> --description <text> --preamble-file <file> [--kind developer|migration] [--force]   (the <repo>-developer or <repo>-migration-developer of the continuous flow, with its provenance)
  lessons add <role> --lesson <rule> --evidence <url|finding:id|run:id> | lessons list [<role>] [--retired] | lessons show <role> | lessons remove <role> <id> | lessons ack <role>   (what developer agents learned from reviews, ADR-035; the only writer; ack is for a person who has read an edited file)
  setup status|org-config [--forget]|migrate [--dry-run]|rollback <backup>   (status and org-config show which org config is in effect and where it came from; the project's setup layout version against the plugin's migrations/; migrations run at session start, init-run and before an agent starts, with a backup under .brief2app/backups; ADR-036)
  runtimes sync [--dry-run]|status   (mirror agents, commands and skills added by hand to one CLI's folder (Claude Code or opencode) to the other's, converted; reports what it will not mirror and why)
  config show|validate [file]|init|migrate <file>
  profiles list|validate
  opencode install [--project <dir> | --global] [--user-org-config <ref>] [--self-improve off|local|on] [--dry-run]   (fallback to opencode's plugin manager: writes the opencode agents, skills, commands and plugin pointer as files; see the opencode guide in docs/)
  opencode uninstall [--project <dir> | --global] [--dry-run]   (removes what the install wrote that nobody edited; the package plugin replaces it)
  improve target|precheck|save-local|prepare|open-pr
  gh preflight <owner/repo>
  ci validate-profiles|validate-examples|protected-paths|secrets-scan|check-repository|release-check|pr-text --pr <json>
`);
};
