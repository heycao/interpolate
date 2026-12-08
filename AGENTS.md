# compact-k

OpenCode plugin: `/compactk <k>` — compacts the first k messages of the session
into a summary using OpenCode's built-in compaction prompt; messages after k stay
verbatim.

## Notes for the agent

- Run `bun run typecheck` (tsc --noEmit) as the authoritative type check.
