# interpolate

OpenCode plugin: `/interpolate <k>` — interpolates the first k messages of the session
into a summary using OpenCode's built-in compaction prompt; messages after k stay
verbatim. In place of k it also takes a level name from the interpolate
report: `momentum`, `balance` or `performative`.

The `interpolator` subagent (`interpolate/`) advises on where to cut a session and
writes the summary for `/interpolate <k>` in a temporary session.

## Notes for the agent

- Run `bun run typecheck` (tsc --noEmit) as the authoritative type check.
