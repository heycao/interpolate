import { describe, expect, test } from "bun:test"
import plugin, { withRetry } from "../index"
import { ALERTING, formatStatus, parseChange, parseReply, parseStatus, type Status } from "../status"

type Message = { id?: string; role: "user" | "assistant" | "tool" | "system"; content: Array<Record<string, unknown>> }
type ContextEvent = { sessionID: string; messages: Message[] }
type Row = { id: string; type: string; finish?: string; text?: string; content?: Array<Record<string, unknown>>; error?: Record<string, unknown>; outcome?: string }
type Notice = { sessionID: string; text: string; resume?: boolean | null }
type Execute = (args: { sessionID: string; prompt: { text?: string } }) => Promise<void>
type Job = { id: string; agent?: string; title?: string; model?: unknown; parentID?: unknown }
type Sent = { sessionID: string; text: string }
type RpcHandlers = { status: (input: unknown) => Promise<unknown> }

const SESSION = "ses_test"
const ENTRY_KEY = `interpolate:${SESSION}`
const NETWORK_FAILURE = "Internal network failure, error id: 20261130175430a0a2856027b8402c, please try again later."
const FAIR_USAGE =
  "Your account's current usage pattern does not comply with the Fair Usage Policy, and your request frequency has been limited. For details, please refer to the Subscription Service Agreement. To restore access, please submit a request."
const DISTILLING = "interpolate: interpolating messages 1..2…"
const DISTILLED = "interpolate: interpolated messages 1..2 of 4; messages 3..4 stay verbatim."
const SUMMARY = "## Objective\n- SUMMARY BODY"
const FINDING = "interpolate: finding the momentum cut…"
const LEVELS_REPORT = [
  "interpolate levels — session ses_test (4 messages, ~40 tok)",
  "already interpolated: none",
  "",
  "  level 1 · momentum        k = 2   end of job 1   saves ~8 tok/request",
  "  level 2 · balance        k = 3   end of job 2   saves ~15 tok/request",
  "  level 3 · performative   k = 3   last message before job 3   saves ~15 tok/request",
  "",
  "Choose one and run: /interpolate <k>",
  "k: momentum=2 balance=3 performative=3",
].join("\n")

function assistant(id: string, toolCalls = 0): Message[] {
  return [
    { id, role: "assistant", content: [{ type: "text", text: "step" }, ...Array.from({ length: toolCalls }, () => ({ type: "tool-call" }))] },
    ...Array.from({ length: toolCalls }, () => ({ role: "tool" as const, content: [{ type: "tool-result" }] })),
  ]
}

function providerError(reason: string, status: number, message: string, retryAfterMs?: number): Error {
  return Object.assign(new Error(message), {
    _tag: "Generate.ProviderRequestError",
    providerID: "provider",
    reason,
    status,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  })
}

const answer = (text: string): Row[] => [
  { id: "job-answer", type: "assistant", content: [{ type: "text", text }] },
  { id: "job-idle", type: "idle", outcome: "succeeded" },
]

const failed = (type: string, message: string, extra: Record<string, unknown> = {}, answerContent?: Row["content"]): Row[] => [
  { id: "job-answer", type: "assistant", finish: "error", content: answerContent ?? [], error: { type, message, ...extra } },
  { id: "job-idle", type: "idle", outcome: "failed", error: { type, message, ...extra } },
]

const rateLimit = (message: string, headers?: Record<string, string>) =>
  failed("provider.rate-limit", message, { status: 429, ...(headers ? { response: { headers } } : {}) })

function harness(options: { stored?: Record<string, unknown>; rows?: Row[]; replies?: Row[][]; wait?: () => Promise<void> } = {}) {
  const storage: Record<string, unknown> = { ...options.stored }
  const synthetics: Notice[] = []
  const jobs: Job[] = []
  const sent: Sent[] = []
  const removed: string[] = []
  const replies: Row[][] = [...(options.replies ?? [])]
  let hook: ((event: ContextEvent) => Promise<void>) | undefined
  let execute: Execute | undefined
  const emitted: Array<[name: string, data: unknown]> = []
  let handlers: RpcHandlers | undefined
  const agents: Record<string, Record<string, unknown>> = {}
  const ctx = {
    storage: {
      get: async (key: string) => storage[key],
      set: async (key: string, value: unknown) => {
        storage[key] = value
      },
    },
    session: {
      hook: async (name: string, fn: (event: ContextEvent) => Promise<void>) => {
        if (name === "context") hook = fn
      },
      context: async ({ sessionID }: { sessionID: string }) =>
        sessionID === SESSION ? (options.rows ?? []) : (replies.shift() ?? answer(SUMMARY)),
      synthetic: async (input: Notice) => {
        synthetics.push(input)
        return {}
      },
      get: async () => ({ model: { providerID: "provider", id: "model" } }),
      create: async (input: Omit<Job, "id">) => {
        const job = { ...input, id: `ses_job_${jobs.length + 1}` }
        jobs.push(job)
        return job
      },
      prompt: async (input: Sent) => {
        sent.push(input)
        return {}
      },
      wait: options.wait ?? (async () => {}),
      remove: async ({ sessionID }: { sessionID: string }) => {
        removed.push(sessionID)
      },
    },
    command: {
      transform: async (fn: (editor: { add: (command: { execute: Execute }) => void }) => void) =>
        fn({ add: (command) => void (execute = command.execute) }),
    },
    rpc: {
      register: async (_definition: unknown, impl: RpcHandlers) => {
        handlers = impl
        return { events: { emit: async (name: string, data: unknown) => void emitted.push([name, data]) } }
      },
    },
    agent: {
      transform: async (fn: (editor: { update: (id: string, change: (agent: Record<string, unknown>) => void) => void }) => void) =>
        fn({ update: (id, change) => change((agents[id] ??= {})) }),
      get: async ({ agentID }: { agentID: string }) => agents[agentID] ?? {},
    },
  }
  return {
    ctx: ctx as unknown as Parameters<typeof plugin.setup>[0],
    storage,
    synthetics,
    jobs,
    sent,
    removed,
    emitted,
    agents,
    status: async (sessionID: string) => {
      if (!handlers) throw new Error("rpc was not registered")
      return handlers.status({ sessionID }) as Promise<{ status?: unknown }>
    },
    hook: () => {
      if (!hook) throw new Error("context hook was not registered")
      return hook
    },
    execute: () => {
      if (!execute) throw new Error("interpolate command was not registered")
      return execute
    },
  }
}

const conversation = (): Message[] => [
  { id: "u1", role: "user", content: [{ type: "text", text: "first" }] },
  ...assistant("a1", 2),
  { id: "u2", role: "user", content: [{ type: "text", text: "second" }] },
  ...assistant("a2", 1),
]

const rows: Row[] = [
  { id: "u1", type: "user", text: "first" },
  { id: "a1", type: "assistant" },
  { id: "u2", type: "user", text: "second" },
  { id: "a2", type: "assistant" },
]

describe("context hook", () => {
  test("replaces exactly the summarized messages and drops the tool results of the last one", async () => {
    const h = harness({ stored: { [ENTRY_KEY]: { k: 2, ids: ["u1", "a1"], summary: "SUMMARY BODY" } } })
    await plugin.setup(h.ctx)
    const event: ContextEvent = { sessionID: SESSION, messages: conversation() }
    await h.hook()(event)
    expect(event.messages.map((message) => message.role)).toEqual(["user", "user", "assistant", "tool"])
    expect(event.messages.map((message) => message.id)).toEqual([undefined, "u2", "a2", undefined])
    expect(event.messages[0]!.content[0]!.text).toContain("Summary of this session's first 2 messages")
    expect(event.messages[0]!.content[0]!.text).toContain("SUMMARY BODY")
  })

  test("migrates an index-only entry by reading the session's own message list", async () => {
    const h = harness({ stored: { [ENTRY_KEY]: { k: 2, summary: "SUMMARY BODY" } }, rows })
    await plugin.setup(h.ctx)
    const event: ContextEvent = { sessionID: SESSION, messages: conversation() }
    await h.hook()(event)
    expect(event.messages.map((message) => message.id)).toEqual([undefined, "u2", "a2", undefined])
    expect(h.storage[ENTRY_KEY]).toEqual({ k: 2, summary: "SUMMARY BODY", ids: ["u1", "a1"] })
  })

  test("leaves the request untouched and warns once when no summarized message is present", async () => {
    const h = harness({ stored: { [ENTRY_KEY]: { k: 2, ids: ["gone-1", "gone-2"], summary: "SUMMARY BODY" } } })
    await plugin.setup(h.ctx)
    const before = conversation()
    const event: ContextEvent = { sessionID: SESSION, messages: before }
    await h.hook()(event)
    await h.hook()(event)
    expect(event.messages).toBe(before)
    expect(h.synthetics).toHaveLength(1)
    expect(h.synthetics[0]!.resume).toBe(false)
    expect(h.synthetics[0]!.text).toContain("context left unchanged")
  })
})

describe("/interpolate command", () => {
  test("runs interpolate in a temporary top-level session, then removes it", async () => {
    const h = harness({ rows })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(h.jobs).toHaveLength(1)
    expect(h.jobs[0]).toMatchObject({ agent: "interpolator", title: "interpolator summary 1..2", model: { providerID: "provider", id: "model" } })
    expect(h.jobs[0]!.parentID).toBeUndefined()
    expect(h.sent.map((item) => item.sessionID)).toEqual([h.jobs[0]!.id])
    expect(h.removed).toEqual([h.jobs[0]!.id])
  })

  test("uses the interpolate agent's model instead of the session's when one is configured", async () => {
    const h = harness({ rows })
    await plugin.setup(h.ctx)
    h.agents["interpolator"]!.model = { providerID: "opencode", id: "deepseek-v4.1-flash-free", variant: "default" }
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(h.jobs[0]!.model).toEqual({ providerID: "opencode", id: "deepseek-v4.1-flash-free", variant: "default" })
  })

  test("marks the prompt as the summarize job and posts notices that do not wake the model or echo the summary", async () => {
    const h = harness({ rows })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(h.sent[0]!.text.startsWith("INTERPOLATE JOB: summarize\n")).toBe(true)
    expect(h.sent[0]!.text).toContain("[1] user: first")
    expect(h.sent[0]!.text).not.toContain("[3] user: second")
    expect(h.storage[ENTRY_KEY]).toEqual({ k: 2, ids: ["u1", "a1"], summary: SUMMARY })
    expect(h.synthetics.map((notice) => notice.resume)).toEqual([false, false])
    expect(h.synthetics[0]!.text).toBe(DISTILLING)
    expect(h.synthetics[1]!.text).toBe(DISTILLED)
  })

  test("feeds the summarizer the answers and the user's words, never the agent's reasoning", async () => {
    const h = harness({
      rows: [
        { id: "u1", type: "user", text: "fix the login bug" },
        {
          id: "a1",
          type: "assistant",
          content: [{ type: "reasoning", text: "THINKING ABOUT THE FIX" }, { type: "text", text: "Fixed in login.ts." }],
        },
        ...rows.slice(2),
      ],
    })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    const prompt = h.sent[0]!.text
    expect(prompt).toContain("[1] user: fix the login bug")
    expect(prompt).toContain("[2] assistant: Fixed in login.ts.")
    expect(prompt).not.toContain("THINKING ABOUT THE FIX")
  })

  test("passes a message longer than four thousand characters to the summarizer whole", async () => {
    const long = `BEGIN ${"detail ".repeat(1000)}END`
    const h = harness({ rows: [{ id: "u1", type: "user", text: "first" }, { id: "a1", type: "assistant", content: [{ type: "text", text: long }] }, ...rows.slice(2)] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(h.sent[0]!.text).toContain(`[2] assistant: ${long}`)
    expect(h.sent[0]!.text).not.toContain("truncated")
  })

  test("stores a summary that comes back wrapped in code fences without the fences", async () => {
    const h = harness({ rows, replies: [answer("```markdown\n## Objective\n- Ship the fix.\n```")] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(h.storage[ENTRY_KEY]).toEqual({ k: 2, ids: ["u1", "a1"], summary: "## Objective\n- Ship the fix." })
    expect(h.sent).toHaveLength(1)
  })

  test("drops a preamble and accepts a heading that is not exactly ## Objective", async () => {
    const h = harness({ rows, replies: [answer("Here is the summary.\n\n# Objective\n- Ship the fix.")] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(h.storage[ENTRY_KEY]).toEqual({ k: 2, ids: ["u1", "a1"], summary: "## Objective\n- Ship the fix." })
    expect(h.sent).toHaveLength(1)
  })

  test("refuses k values that are not positive integers without running interpolate", async () => {
    const h = harness({ rows })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "soon" } })
    expect(h.jobs).toHaveLength(0)
    expect(h.synthetics[0]!.resume).toBe(false)
    expect(h.synthetics[0]!.text).toContain('"soon" is not a count or a level')
    expect(h.emitted).toEqual([["changed", { sessionID: SESSION, status: { phase: "refused", reason: '"soon" is not a count or a level' } }]])
  })
})

describe("/interpolate level names", () => {
  test("asks interpolate for the levels, then interpolates up to that level without touching the status line in between", async () => {
    const h = harness({ rows, replies: [answer(LEVELS_REPORT)] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "momentum" } })
    expect(h.jobs.map((job) => job.title)).toEqual(["interpolator momentum cut", "interpolator summary 1..2"])
    expect(h.sent[0]!.text.startsWith("INTERPOLATE JOB: advise\nSession: ses_test\n")).toBe(true)
    expect(h.sent[0]!.text).toContain("/interpolate momentum")
    expect(h.sent[1]!.text.startsWith("INTERPOLATE JOB: summarize\n")).toBe(true)
    expect(h.storage[ENTRY_KEY]).toEqual({ k: 2, ids: ["u1", "a1"], summary: SUMMARY })
    expect(h.synthetics.map((notice) => notice.text)).toEqual([FINDING, DISTILLING, DISTILLED])
    expect(h.emitted.map(([, data]) => (data as { status: Status }).status)).toEqual([
      { phase: "interpolating", k: 2 },
      { phase: "interpolated", k: 2 },
    ])
    expect(h.removed).toEqual(h.jobs.map((job) => job.id))
  })

  test("reads the k: line first and the level line when the k: line is missing", async () => {
    const conflicting = LEVELS_REPORT.replace("level 1 · momentum        k = 2", "level 1 · momentum        k = 3")
    const first = harness({ rows, replies: [answer(conflicting)] })
    await plugin.setup(first.ctx)
    await first.execute()({ sessionID: SESSION, prompt: { text: "momentum" } })
    expect(first.storage[ENTRY_KEY]).toMatchObject({ k: 2 })

    const prose = LEVELS_REPORT.replace("k: momentum=2 balance=3 performative=3", "").replace("k = 3   end of job 2", "k = 2   end of job 2   (next end, k = 3)")
    const second = harness({ rows, replies: [answer(prose)] })
    await plugin.setup(second.ctx)
    await second.execute()({ sessionID: SESSION, prompt: { text: "balance" } })
    expect(second.storage[ENTRY_KEY]).toMatchObject({ k: 2 })
    expect(second.jobs.map((job) => job.title)).toEqual(["interpolator balance cut", "interpolator summary 1..2"])
  })

  test("accepts a level name in any letter case", async () => {
    const h = harness({ rows, replies: [answer(LEVELS_REPORT)] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "PERFORMATIVE" } })
    expect(h.jobs.map((job) => job.title)).toEqual(["interpolator performative cut", "interpolator summary 1..3"])
    expect(h.storage[ENTRY_KEY]).toMatchObject({ k: 3 })
  })

  test("refuses with the whole report when the level has no cut", async () => {
    const noCut = LEVELS_REPORT.replace("level 1 · momentum        k = 2   end of job 1   saves ~8 tok/request", "level 1 · momentum        no cut: the first job after messages 1..1 is unfinished").replace("k: momentum=2", "k: momentum=-")
    const h = harness({ rows, replies: [answer(noCut)] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "momentum" } })
    expect(h.sent).toHaveLength(1)
    expect(h.storage[ENTRY_KEY]).toBeUndefined()
    expect(h.synthetics.map((notice) => notice.text)).toEqual([
      FINDING,
      "interpolate: momentum has no cut — the first job after messages 1..1 is unfinished. Context unchanged.\n\n" + noCut,
    ])
    expect(await h.status(SESSION)).toEqual({ status: { phase: "refused", reason: "momentum has no cut: the first job after messages 1..1 is unfinished" } })
    expect(h.removed).toEqual([h.jobs[0]!.id])
  })

  test("takes the reason from the report when no level has a cut", async () => {
    const none = ["no cut at any level yet — session ses_test (6 messages)", "  the only job after messages 1..3 is still open", "  k = 6 becomes available when that job is no longer running", "k: momentum=- balance=- performative=-"].join("\n")
    const h = harness({ rows, replies: [answer(none)] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "balance" } })
    expect(h.synthetics[1]!.text).toBe(
      "interpolate: balance has no cut — the only job after messages 1..3 is still open k = 6 becomes available when that job is no longer running. Context unchanged.\n\n" + none,
    )
    expect(await h.status(SESSION)).toEqual({
      status: { phase: "refused", reason: "balance has no cut: the only job after messages 1..3 is still open k = 6 becomes available when that job is no longer running" },
    })
  })

  test("joins the indented continuation of a level's reason", async () => {
    const wrapped = [
      "interpolate levels — session ses_test (6 messages)",
      "  level 1 · momentum   no cut: k = 3 (end of job 1) saves ~-1,281 tok/request.",
      "                          The whole context is ~38 tok.",
      "  level 2 · balance    no cut: the only job end at or before the bound is",
      "                          msg 3, the same k as level 1.",
      "  level 3 · performative   no cut: bound is msg 4.",
    ].join("\n")
    const h = harness({ rows, replies: [answer(wrapped)] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "balance" } })
    expect(await h.status(SESSION)).toEqual({
      status: { phase: "refused", reason: "balance has no cut: the only job end at or before the bound is msg 3, the same k as level 1." },
    })
  })

  test("retries a profile failure instead of treating dashes as no cut", async () => {
    const missed = ["Unable to profile session `ses_short`: the profile script returned HTTP 404.", "k: momentum=- balance=- performative=-"].join("\n")
    const h = harness({ rows, replies: [answer(missed), answer(LEVELS_REPORT)] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "momentum" } })
    expect(h.sent[1]!.text).toContain("Previous report, which was refused:\n" + missed)
    expect(h.sent[1]!.text.endsWith(`Session: ${SESSION}`)).toBe(true)
    expect(h.storage[ENTRY_KEY]).toMatchObject({ k: 2 })
  }, 10_000)

  test("retries an unreadable report once, then fails with that report in the notice", async () => {
    const h = harness({ rows, replies: [answer("No levels here."), answer("Still none.")] })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "momentum" } })).rejects.toThrow("the report has no k for level 1 (momentum)")
    expect(h.sent).toHaveLength(2)
    expect(h.synthetics.map((notice) => notice.text)).toEqual([
      FINDING,
      "interpolate: finding the momentum cut failed — unusable report: the report has no k for level 1 (momentum); retry 2/2 in 2s…\n\nNo levels here.",
      "interpolate: finding the momentum cut failed after 2 attempts — unusable report: the report has no k for level 1 (momentum). Context unchanged.\n\nStill none.",
    ])
    expect(await h.status(SESSION)).toEqual({ status: { phase: "failed" } })
    expect(h.removed).toEqual(h.jobs.map((job) => job.id))
  }, 10_000)

  test("retries a failed advice job and still interpolates", async () => {
    const h = harness({ rows, replies: [rateLimit(NETWORK_FAILURE, { "retry-after": "0" }), answer(LEVELS_REPORT)] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "momentum" } })
    expect(h.synthetics.map((notice) => notice.text)).toEqual([
      FINDING,
      `interpolate: finding the momentum cut failed — provider.rate-limit (HTTP 429): ${NETWORK_FAILURE}; retry 2/4 in 0s…`,
      DISTILLING,
      DISTILLED,
    ])
    expect(h.emitted.map(([, data]) => (data as { status: Status }).status)).toEqual([
      { phase: "interpolating", k: 2 },
      { phase: "interpolated", k: 2 },
    ])
    expect(h.storage[ENTRY_KEY]).toMatchObject({ k: 2 })
  })
})

describe("/interpolate retry", () => {
  test("retries a rate limit and still stores the entry", async () => {
    const h = harness({ rows, replies: [rateLimit(NETWORK_FAILURE, { "retry-after": "0" }), answer(SUMMARY)] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(h.sent).toHaveLength(2)
    expect(h.jobs).toHaveLength(2)
    expect(h.removed).toEqual(h.jobs.map((job) => job.id))
    expect(h.storage[ENTRY_KEY]).toEqual({ k: 2, ids: ["u1", "a1"], summary: SUMMARY })
    expect(h.synthetics.map((notice) => notice.text)).toEqual([
      DISTILLING,
      `interpolate: interpolating failed — provider.rate-limit (HTTP 429): ${NETWORK_FAILURE}; retry 2/4 in 0s…`,
      DISTILLED,
    ])
    expect(h.synthetics.every((notice) => notice.resume === false)).toBe(true)
  })

  test("gives up after the last attempt, reports it, and leaves context unchanged", async () => {
    const h = harness({ rows, replies: Array.from({ length: 4 }, () => rateLimit(NETWORK_FAILURE, { "retry-after": "0" })) })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toThrow(NETWORK_FAILURE)
    expect(h.sent).toHaveLength(4)
    expect(h.storage[ENTRY_KEY]).toBeUndefined()
    const texts = h.synthetics.map((notice) => notice.text)
    expect(texts).toHaveLength(5)
    expect(texts[1]).toContain("retry 2/4")
    expect(texts[3]).toContain("retry 4/4")
    expect(texts[4]).toBe(`interpolate: interpolating failed after 4 attempts — provider.rate-limit (HTTP 429): ${NETWORK_FAILURE}. Context unchanged.`)
  })

  test("does not retry a failure that cannot succeed on retry", async () => {
    const h = harness({ rows, replies: [failed("provider.invalid-request", "Prompt is too long", { status: 400 })] })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toThrow("Prompt is too long")
    expect(h.sent).toHaveLength(1)
    expect(h.synthetics[1]!.text).toBe(
      "interpolate: interpolating failed after 1 attempt — provider.invalid-request (HTTP 400): Prompt is too long. Context unchanged.",
    )
  })

  test("does not wait when the provider asks for longer than the retry limit", async () => {
    const h = harness({ rows, replies: [rateLimit("slow down", { "retry-after": "60" })] })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toThrow("slow down")
    expect(h.sent).toHaveLength(1)
    expect(h.synthetics[1]!.text).toBe(
      "interpolate: interpolating failed — provider.rate-limit (HTTP 429): slow down; the provider asked for a 60s wait, over the 30s retry limit. Context unchanged.",
    )
  })

  test("gives up at once on a Fair Usage Policy rejection and reports the whole message", async () => {
    const h = harness({ rows, replies: [rateLimit(FAIR_USAGE, { "retry-after": "0" })] })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toThrow(FAIR_USAGE)
    expect(h.sent).toHaveLength(1)
    expect(h.removed).toEqual([h.jobs[0]!.id])
    expect(h.synthetics[1]!.text).toBe(`interpolate: interpolating failed after 1 attempt — provider.rate-limit (HTTP 429): ${FAIR_USAGE}. Context unchanged.`)
  })

  test("retries an unusable reply once, then gives up", async () => {
    const h = harness({ rows, replies: [answer("Here is what happened."), answer("Still no heading.")] })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toThrow('the reply has no "## Objective" heading')
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1]!.text).toContain("Previous reply, which was refused:\nHere is what happened.")
    expect(h.sent[1]!.text.endsWith('The first line must be "## Objective".')).toBe(true)
    expect(h.storage[ENTRY_KEY]).toBeUndefined()
    expect(h.synthetics.map((notice) => notice.text)).toEqual([
      DISTILLING,
      'interpolate: interpolating failed — unusable reply: the reply has no "## Objective" heading; retry 2/2 in 2s…\n\nHere is what happened.',
      'interpolate: interpolating failed after 2 attempts — unusable reply: the reply has no "## Objective" heading. Context unchanged.\n\nStill no heading.',
    ])
  }, 10_000)

  test("does not retry when the summarizer is interrupted", async () => {
    const interrupted: Row[] = [
      { id: "job-answer", type: "assistant", finish: "error", content: [{ type: "text", text: "## Objective" }], error: { type: "aborted", message: "Step interrupted" } },
      { id: "job-idle", type: "idle", outcome: "interrupted" },
    ]
    const h = harness({ rows, replies: [interrupted] })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toThrow("Step interrupted")
    expect(h.sent).toHaveLength(1)
    expect(h.storage[ENTRY_KEY]).toBeUndefined()
    expect(h.synthetics[1]!.text).toBe("interpolate: interpolating failed after 1 attempt — aborted: Step interrupted. Context unchanged.")
  })

  test("reports a summarizer session that failed before any reply", async () => {
    const unrouted: Row[] = [{ id: "job-idle", type: "idle", outcome: "failed", error: { type: "provider.no-route", message: "Model unavailable: provider/model" } }]
    const h = harness({ rows, replies: [unrouted] })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toThrow("Model unavailable: provider/model")
    expect(h.sent).toHaveLength(1)
    expect(h.synthetics[1]!.text).toBe("interpolate: interpolating failed after 1 attempt — provider.no-route: Model unavailable: provider/model. Context unchanged.")
  })

  test("removes the temporary session even when waiting fails", async () => {
    const h = harness({ rows, wait: async () => Promise.reject(new Error("server gone")) })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toThrow("server gone")
    expect(h.removed).toEqual([h.jobs[0]!.id])
    expect(h.synthetics[1]!.text).toBe("interpolate: interpolating failed after 1 attempt — unknown error: server gone. Context unchanged.")
  })

  test("keeps waiting while the summarizer session has neither replied nor ended", async () => {
    const h = harness({ rows })
    const context = h.ctx.session.context.bind(h.ctx.session)
    let reads = 0
    h.ctx.session.context = (async (input: { sessionID: string }) => {
      const rows = await context(input)
      return input.sessionID !== SESSION && reads++ < 2 ? [{ id: "job-prompt", type: "user", text: "INTERPOLATE JOB: summarize" }] : rows
    }) as typeof h.ctx.session.context
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(reads).toBe(3)
    expect(h.storage[ENTRY_KEY]).toEqual({ k: 2, ids: ["u1", "a1"], summary: SUMMARY })
    expect(h.removed).toEqual([h.jobs[0]!.id])
  })
})

describe("withRetry", () => {
  const fakeSleep = () => {
    const slept: number[] = []
    return { slept, sleep: async (ms: number) => void slept.push(ms) }
  }

  test("backs off 2s, 4s, 8s between attempts when the provider gives no wait", async () => {
    const { slept, sleep } = fakeSleep()
    let runs = 0
    const result = await withRetry(
      async () => {
        runs += 1
        if (runs < 3) throw providerError("provider", 500, NETWORK_FAILURE)
        return "ok"
      },
      sleep,
      {
        onRetry: async () => {},
        onGiveUp: async () => {
          throw new Error("must not give up")
        },
      },
    )
    expect(result).toBe("ok")
    expect(runs).toBe(3)
    expect(slept).toEqual([2_000, 4_000])
  })

  test("uses the provider's requested wait when it is within the limit", async () => {
    const { slept, sleep } = fakeSleep()
    let runs = 0
    await withRetry(
      async () => {
        runs += 1
        if (runs < 3) throw providerError("rate_limit", 429, "slow down", 1_500)
        return "ok"
      },
      sleep,
      { onRetry: async () => {}, onGiveUp: async () => {} },
    )
    expect(slept).toEqual([1_500, 1_500])
  })

  test("retries a server error whatever its reason and caps an unusable reply at two attempts", async () => {
    const { slept, sleep } = fakeSleep()
    let serverErrors = 0
    await withRetry(
      async () => {
        serverErrors += 1
        if (serverErrors < 3) throw providerError("request", 503, "unavailable")
        return "ok"
      },
      sleep,
      { onRetry: async () => {}, onGiveUp: async () => {} },
    )
    expect(serverErrors).toBe(3)
    expect(slept).toEqual([2_000, 4_000])

    const unusable = Object.assign(new Error("no heading"), { label: "unusable reply", reason: "unusable" })
    const givenUp: number[] = []
    let replies = 0
    await expect(
      withRetry(
        async () => {
          replies += 1
          throw unusable
        },
        sleep,
        {
          onRetry: async () => {},
          onGiveUp: async ({ attempts }) => void givenUp.push(attempts),
        },
      ),
    ).rejects.toBe(unusable)
    expect(replies).toBe(2)
    expect(givenUp).toEqual([2])
  })

  test("rethrows the last error after the final attempt", async () => {
    const { slept, sleep } = fakeSleep()
    const failure = providerError("overloaded", 529, "overloaded")
    const givenUp: Array<{ attempts: number; requestedMs?: number }> = []
    await expect(
      withRetry(
        () => Promise.reject(failure),
        sleep,
        {
          onRetry: async () => {},
          onGiveUp: async ({ attempts, requestedMs }) => void givenUp.push({ attempts, requestedMs }),
        },
      ),
    ).rejects.toBe(failure)
    expect(slept).toEqual([2_000, 4_000, 8_000])
    expect(givenUp).toEqual([{ attempts: 4, requestedMs: undefined }])
  })

  test("never retries errors without a transient reason", async () => {
    const { slept, sleep } = fakeSleep()
    const failure = new TypeError("fetch failed")
    const givenUp: number[] = []
    let runs = 0
    await expect(
      withRetry(
        () => (runs++, Promise.reject(failure)),
        sleep,
        { onRetry: async () => {}, onGiveUp: async ({ attempts }) => void givenUp.push(attempts) },
      ),
    ).rejects.toBe(failure)
    expect(runs).toBe(1)
    expect(slept).toEqual([])
    expect(givenUp).toEqual([1])
  })
})

describe("interpolator subagent", () => {
  test("is registered as a subagent that advises, summarizes only on the job prompt, and may only run the profile script", async () => {
    const h = harness()
    await plugin.setup(h.ctx)
    const interpolator = h.agents["interpolator"]!
    expect(interpolator).toMatchObject({ name: "Interpolator", mode: "subagent" })
    expect(h.agents["interpolate"]).toBeUndefined()
    expect(interpolator.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "external_directory", resource: "*", effect: "allow" },
      { action: "shell", resource: expect.stringMatching(/^bun .*\/interpolate\/profile\.ts$/), effect: "allow" },
      { action: "shell", resource: expect.stringMatching(/^bun .*\/interpolate\/profile\.ts \*$/), effect: "allow" },
    ])
    expect(interpolator.system).toContain("--procedure")
    expect(interpolator.system).toContain("interpolate/profile.ts")
    expect(interpolator.system).not.toContain("procedure.md")
    expect(interpolator.system).toContain("You are interpolator")
    expect(interpolator.system).toContain("INTERPOLATE JOB: summarize")
    expect(interpolator.system).toContain("INTERPOLATE JOB: advise")
    expect(interpolator.system).toContain("/interpolate momentum")
    expect(interpolator.system).toContain("k: line")
    expect(interpolator.system).toContain("Never summarize a session in the advise job")
    expect(interpolator.system).toContain("/interpolate <k>")
    expect(interpolator.description).toContain("momentum, balance and performative")
  })
})

describe("status rpc", () => {
  const phases = (h: ReturnType<typeof harness>): Status[] => h.emitted.map(([, data]) => (data as { status: Status }).status)
  const targets = (h: ReturnType<typeof harness>) => h.emitted.map(([name, data]) => [name, (data as { sessionID: string }).sessionID])

  test("answers from the stored entry and announces each phase of a run", async () => {
    const stored = harness({ stored: { [ENTRY_KEY]: { k: 2, ids: ["u1", "a1"], summary: "SUMMARY BODY" } } })
    await plugin.setup(stored.ctx)
    expect(await stored.status(SESSION)).toEqual({ status: { phase: "interpolated", k: 2 } })

    const h = harness({ rows, replies: [rateLimit(NETWORK_FAILURE, { "retry-after": "0" }), answer(SUMMARY)] })
    await plugin.setup(h.ctx)
    expect(await h.status(SESSION)).toEqual({})
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(phases(h)).toEqual([
      { phase: "interpolating", k: 2 },
      { phase: "retry", attempt: 2, attempts: 4 },
      { phase: "interpolated", k: 2 },
    ])
    expect(targets(h)).toEqual([
      ["changed", SESSION],
      ["changed", SESSION],
      ["changed", SESSION],
    ])
    expect(await h.status(SESSION)).toEqual({ status: { phase: "interpolated", k: 2 } })
  })

  test("reports a run that gave up and a summary that is no longer in the context", async () => {
    const h = harness({ rows, replies: [failed("provider.invalid-request", "Prompt is too long", { status: 400 })] })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toThrow("Prompt is too long")
    expect(phases(h)).toEqual([{ phase: "interpolating", k: 2 }, { phase: "failed" }])
    expect(await h.status(SESSION)).toEqual({ status: { phase: "failed" } })

    const detached = harness({ stored: { [ENTRY_KEY]: { k: 2, ids: ["gone-1", "gone-2"], summary: "SUMMARY BODY" } } })
    await plugin.setup(detached.ctx)
    await detached.hook()({ sessionID: SESSION, messages: conversation() })
    await detached.hook()({ sessionID: SESSION, messages: conversation() })
    expect(phases(detached)).toEqual([{ phase: "not-in-context" }])
    expect(await detached.status(SESSION)).toEqual({ status: { phase: "not-in-context" } })
  })

  test("announces each refusal and keeps the latest one as the status", async () => {
    const h = harness({ rows })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "soon" } })
    expect(phases(h)).toEqual([{ phase: "refused", reason: '"soon" is not a count or a level' }])
    await h.execute()({ sessionID: SESSION, prompt: { text: "4" } })
    expect(phases(h)).toEqual([
      { phase: "refused", reason: '"soon" is not a count or a level' },
      { phase: "refused", reason: "nothing to interpolate: session has 4 messages" },
    ])
    expect(h.synthetics).toHaveLength(2)
    expect(await h.status(SESSION)).toEqual({ status: { phase: "refused", reason: "nothing to interpolate: session has 4 messages" } })
  })

  test("narrows the wire to well-formed statuses only", () => {
    expect(parseStatus({ phase: "interpolating", k: 12 })).toEqual({ phase: "interpolating", k: 12 })
    expect(parseStatus({ phase: "retry", attempt: 2, attempts: 4 })).toEqual({ phase: "retry", attempt: 2, attempts: 4 })
    expect(parseStatus({ phase: "interpolated", k: 0 })).toEqual({ phase: "interpolated", k: 0 })
    expect(parseStatus({ phase: "failed" })).toEqual({ phase: "failed" })
    expect(parseStatus({ phase: "not-in-context" })).toEqual({ phase: "not-in-context" })
    expect(parseStatus({ phase: "refused", reason: "nothing to interpolate: session has 4 messages" })).toEqual({
      phase: "refused",
      reason: "nothing to interpolate: session has 4 messages",
    })
    for (const malformed of [
      undefined,
      null,
      "compacted",
      {},
      { phase: "compacted" },
      { phase: "summarizing", k: "1" },
      { phase: "interpolating", k: "1" },
      { phase: "interpolating", k: -1 },
      { phase: "retry", attempt: 1 },
      { phase: "refused" },
      { phase: "refused", reason: " " },
      { phase: "refused", reason: 7 },
      { phase: "unknown" },
    ])
      expect(parseStatus(malformed)).toBeUndefined()
    expect(parseReply({ status: { phase: "interpolated", k: 3 } })).toEqual({ phase: "interpolated", k: 3 })
    expect(parseReply({})).toBeUndefined()
    expect(parseChange({ sessionID: SESSION, status: { phase: "failed" } })).toEqual({ sessionID: SESSION, status: { phase: "failed" } })
    expect(parseChange({ status: { phase: "failed" } })).toBeUndefined()
    expect(parseChange({ sessionID: SESSION, status: { phase: "botched" } })).toBeUndefined()
  })

  test("formats each phase and marks the ones that need attention", () => {
    const statuses: Status[] = [
      { phase: "interpolating", k: 12 },
      { phase: "retry", attempt: 2, attempts: 4 },
      { phase: "interpolated", k: 12 },
      { phase: "failed" },
      { phase: "not-in-context" },
      { phase: "refused", reason: "nothing to interpolate: session has 4 messages" },
    ]
    expect(statuses.map(formatStatus)).toEqual([
      "interpolating 1–12…",
      "retry 2/4…",
      "1–12 interpolated",
      "failed · context unchanged",
      "interpolated messages not in context",
      "refused · nothing to interpolate: session has 4 messages",
    ])
    expect(statuses.filter((status) => ALERTING.has(status.phase)).map(formatStatus)).toEqual([
      "failed · context unchanged",
      "interpolated messages not in context",
      "refused · nothing to interpolate: session has 4 messages",
    ])
  })
})
