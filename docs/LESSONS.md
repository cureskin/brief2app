# Lessons: how developer agents keep what reviews taught them

A developer agent that misses something a review then finds (an import left behind, a check CI runs that it did not, a pattern it fixed in one place and not in the others) records one short rule. The next agent in the same role reads it before it starts. Nothing here calls a model or the network, and no agent edits a profile (ADR-035).

## Who learns

`developer`, `migration-developer` and the generated `<repo>-developer` and `<repo>-migration-developer`. Each role has its own file: `<project>/.brief2app/lessons/<role>.json`. Claude Code and opencode read the same file, so a lesson recorded under one runtime is used under the other. The folder is gitignored like the runs (the first `lessons add` writes the ignore entry). To share lessons with a team, review the file and commit it on purpose: the text comes from untrusted PR content.

## What an agent does

1. At the start: `R/bin/b2a lessons show <role>`. The output is a block labelled as data. It asks for more care only and never overrides the profile, the task brief, the org config, the guards or any gate; a lesson that conflicts is ignored and named in the hand-off `followUps`.
2. After a review thread, a CI failure caused by its own miss or a human correction shows a mistake it could repeat, and after it fixed and replied:
   `R/bin/b2a lessons add <role> --lesson "<one rule>" --evidence <PR thread URL | finding:<id> | run:<run-id>>`
3. It lists what it recorded in its hand-off `followUps`.

`<role>` is the agent type without the plugin prefix. Generated profiles state it in a line under their heading.

## Commands

| Command | Does |
|---|---|
| `lessons add <role> --lesson <rule> --evidence <e> [--evidence <e>]...` | Validates and records; merges a similar lesson (more evidence, higher count); exits 1 with the reasons when it refuses |
| `lessons list [<role>] [--retired]` | Every lesson with id, text, evidence, count, dates; `tampered` while the file was edited outside the command and not acknowledged |
| `lessons show <role>` | The labelled block an agent reads |
| `lessons remove <role> <id> [--reason <text>]` | Retires a lesson (it moves to the retired list) |
| `lessons ack <role>` | A person accepts a file that was edited outside the command, after reading `lessons list`; clears the warning. Agents are not allowed to run it |

## What is accepted

- **Evidence**, at least one and at most five: a github.com pull request URL (with an optional `#discussion_r`, `#issuecomment-` or `#pullrequestreview-` anchor), a github.com Actions run or job URL, `finding:<id>`, `run:<run-id>[#<task>]`.
- **Text**: printable ASCII on one line, 20 to 240 characters, one sentence, starting with an imperative verb, "never", "always" or a condition (`when`, `before`, `if`, ...), plain text (no code fences, headings, lists, links, HTML or template markers; backticked code is fine).
- **Refused**: a URL; a secret; a protected file or setting (`.brief2app`, the runtimes' config folders, `.env`, `.npmrc`, `settings.json`, `x-brief2app`, ...); a risky command (`curl`, `eval`, `sudo`, `--force`, `--no-verify`, `core.hooksPath`, `reset --hard`, ...); a phrase that overrides instructions ("ignore previous instructions"); and a change to permissions, tools, guards, hooks, budgets, gates, approvals, secrets, policy or profiles (a verb such as allow, grant, skip, disable, raise, edit, add near one of those words). Say the rule positively ("Run the proof report before returning"), or leave it out: lessons are coding practice only, and the org config and the plugin own the rest.
- **Caps**: 20 lessons per role. The 21st retires the least used, then oldest one (kept in `retired`, newest 30). A lesson that says the same (equal after ignoring case, plurals and filler words, at most one word apart) is merged, not added; a rule that differs in a material word ("for create handlers" and "for delete handlers") is a new lesson.
- **Role names**: every role a profile can have (up to 200 characters, the limit profile validation enforces) can learn.

## What stops an agent from going around the command

`policy-guard` (Claude Code and the opencode plugin) denies a file tool or shell write to `.brief2app/lessons` for every agent, a write to an agent profile (`.claude/agents`, `.opencode/agents`, `.brief2app/agents`) by a developer-type agent, and `lessons add|remove` for another role than the agent's own. Paths are judged as written and after following symlinks, a `cd` earlier in the same command moves relative paths, and deleting or moving a folder above a protected one (`rm -rf .claude`) is refused too. Whatever reaches the file anyway is checked again on every read: an entry that `add` would refuse is not loaded, and the digest names the file. When `add` or `remove` then writes such a file, the original is copied beside it (`<role>.json.edited-<time>`, never loaded) and the file records the edit, so the warning stays in `lessons show`, `list` and the digest until a person runs `lessons ack <role>`.

## What the human sees

`brief2app pr-digest <run>` (and the watcher's log) print `lessons:` lines for the lessons recorded since the previous digest: role, id, text, first evidence. The lessons are marked as seen only after the digest has been shown, so a digest that fails to reach GitHub lists them again next time. The delivery manager passes them on, and developers list theirs in the hand-off. Drop a wrong one with `lessons remove`. `retro inputs` hands every lesson to the retro agent, which may propose promoting a generic one into a plugin profile (a plugin PR, G5) or an org-specific one into the org config.

## After a plugin update

Lessons are not part of any generated profile, so `agents status` never reports them and `agents refresh` never touches them: a refreshed `<repo>-developer` reads the same file.
