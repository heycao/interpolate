---
name: distill-advisor
description: Recommend the value of k for /distill — use when deciding how many of a session's first messages to distill, before distilling a long session, or when asked which messages are safe to summarize. Produces up to three k options (conservative, balanced, aggressive) with token savings, reasons, and risks for each. Never runs /distill itself.
---

# distill-advisor

Produce distillation options for a session. Output options only — the user
chooses and runs `/distill <k>` themselves.

## Procedure

1. Identify the session. Use the session ID the user gave. Otherwise fetch
   `opencode api get /api/session/active` and confirm with the user before
   analyzing a different session than expected.

2. Fetch the whole transcript. The message endpoint returns pages of 50,
   newest first:

   ```sh
   opencode api get /api/session/<sessionID>/message
   ```

   If the response has `cursor.next`, fetch it with
   `opencode api get "/api/session/<sessionID>/message?cursor=<cursor.next>"`
   and repeat until a page has no `cursor.next` or empty `data`. Concatenate
   all pages, then reverse to oldest-first. Number messages 1-based from the
   true oldest message.

3. Build the size profile from each message's OWN text, never from
   `.tokens.input` (that field is the request's whole input context, not the
   message's size — summing it double-counts the prefix and inflates
   everything):

   - assistant: join the `text` parts of its `.content` array
   - user and synthetic: the flat `.text` string
   - idle: no text — zero tokens
   - estimated tokens = characters of that text divided by 4, marked with `~`

   Record per message: index, type, ~tokens, one-line snippet. Sum the total.

4. Locate the current task arc: scan backward from the latest message to the
   most recent substantive user request that started the work now in progress.
   Every message from that request onward is the arc. No option may place k
   inside the arc.

5. Find candidate boundaries before the arc: topic-shift points — a new user
   request, a phase change, or a long idle gap. A cut at a shift means
   k = the index of the LAST message of the old phase; the shift message
   itself (index k+1) stays verbatim.

6. Select up to three options from the candidates:
   - conservative — smallest k that removes only clearly stale prefix
     (exploration, superseded tool output, completed subtasks).
   - balanced — the last substantive task boundary strictly before the
     current task arc, not the arc's own edge.
   - aggressive — the arc's own edge: the largest k that still keeps the
     entire current task arc verbatim.
   - Skip any option equal to another. When two candidate cuts are within 2
     messages of each other, keep only one.

   If the transcript is short or the prefix is small (under ~2k tokens),
   output a "distillation not worthwhile" verdict with the numbers instead.

7. For each option compute savings: ~tokens of messages 1..k minus ~300
   (summary cost). Scan messages 1..k for risks: unanswered user questions,
   decisions still in effect, unresolved errors, file paths still being
   edited. These are what the summary must carry.

## Output format

```
distill options — session <id> (<total> messages, ~<T> tokens)

  k = <n>  conservative  saves ~<x> tok/request
           Why: <what msgs 1..n are, and where the cut lands>
           Kept verbatim: msgs <n+1>..<total>
           Summary must carry: <risks, or "nothing critical">

  k = <n>  balanced       saves ~<x> tok/request
           ...

  k = <n>  aggressive     saves ~<x> tok/request
           ...

Choose one and run: /distill <k>
```

## Rules

- Never execute /distill. Recommendations only.
- Never propose k inside the current task arc.
- Size every message by its own text (chars ÷ 4). Never use `.tokens.input`.
- All token numbers are estimates; mark them with `~`.
- Report facts. The user judges.
