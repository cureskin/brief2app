> **Running on opencode.** This copy of a brief2app skill was rendered for opencode from the Claude Code original, by the
> brief2app plugin (or by `brief2app opencode install`). The steps are the same; map the names as follows. A plugin update
> renders it again (`opencode plugin update`; a file-copy install needs its install command re-run).
>
> | In the steps | On opencode |
> |---|---|
> | `AskUserQuestion` | the `question` tool |
> | the `Agent` tool with `subagent_type: brief2app:<folder>:<role>` | the `subagent` tool with `agent: <role>` (the brief2app agents) |
> | `Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash` | `read`, `write` or `edit`, `glob`, `grep`, `shell` |
> | the Bash tool `timeout`, `run_in_background` | the `shell` tool `timeout` (milliseconds) and `background` |
> | `/brief2app:<skill>` | `/brief2app-<skill>` |
> | `<arguments>` | what the user typed after the command, or asked for in the message that loaded this skill |
> | the model per role from `B2A models` | already set in each agent file (`model`), or inherited from the session; do not pass `model` to `subagent` |
> | Workflows, `TaskStop`, `/agents` | not available: do the fallback the steps name (run the agents yourself), stop a command through its own `shell` call, and note that agent files reload by themselves |
>
> A subagent always runs in the background on opencode: the call returns a session id at once and you get a
> `<background-result>` message when the agent goes idle. Register it with `agents start`, end your turn, and continue
> from the result message; never poll. Each agent's final message is checked by the brief2app plugin when it goes idle,
> and a result that does not match its schema is sent back to the agent.
