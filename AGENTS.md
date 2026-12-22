# distill

OpenCode plugin: `/distill <k>` — distills the first k messages of the session
into a summary using OpenCode's built-in compaction prompt; messages after k stay
verbatim. In place of k it also takes a level name from the distillor
report: `momentum`, `balance` or `performative`.

The `distillor` subagent (`distillor/`) advises on where to cut a session and
writes the summary for `/distill <k>` in a temporary session.

## Notes for the agent

- Run `bun run typecheck` (tsc --noEmit) as the authoritative type check.
