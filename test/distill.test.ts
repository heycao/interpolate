import { describe, expect, test } from "bun:test"
import plugin, { withRetry } from "../index"
import { ALERTING, formatStatus, parseChange, parseReply, parseStatus, type Status } from "../status"

type Message = { id?: string; role: "user" | "assistant" | "tool" | "system"; content: Array<Record<string, unknown>> }
type ContextEvent = { sessionID: string; messages: Message[] }
type Row = { id: string; type: string; text?: string; content?: Array<Record<string, unknown>> }
type Notice = { sessionID: string; text: string; resume?: boolean | null }
type Execute = (args: { sessionID: string; prompt: { text?: string } }) => Promise<void>
type Outcome = { text: string } | Error
type RpcHandlers = { status: (input: unknown) => Promise<unknown> }

const SESSION = "ses_test"
const ENTRY_KEY = `distill:${SESSION}`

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

const NETWORK_FAILURE = "Internal network failure, error id: 20261130175430a0a2856027b8402c, please try again later."

function harness(options: { stored?: Record<string, unknown>; rows?: Row[]; outcomes?: Outcome[] } = {}) {
  const storage: Record<string, unknown> = { ...options.stored }
  const synthetics: Notice[] = []
  const generated: Array<{ prompt: string; model: unknown }> = []
  const outcomes: Outcome[] = [...(options.outcomes ?? [])]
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
      context: async () => options.rows ?? [],
      synthetic: async (input: Notice) => {
        synthetics.push(input)
        return {}
      },
      get: async () => ({ model: { providerID: "provider", id: "model" } }),
    },
    command: {
      transform: async (fn: (editor: { add: (command: { execute: Execute }) => void }) => void) =>
        fn({ add: (command) => void (execute = command.execute) }),
    },
    experimental: {
      generate: {
        text: async (input: { prompt: string; model: unknown }) => {
          generated.push(input)
          const next = outcomes.shift()
          if (next instanceof Error) throw next
          return next ?? { text: "SUMMARY BODY" }
        },
      },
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
    },
  }
  return {
    ctx: ctx as unknown as Parameters<typeof plugin.setup>[0],
    storage,
    synthetics,
    generated,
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
      if (!execute) throw new Error("distill command was not registered")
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

describe("/distill command", () => {
  test("stores id anchors and posts notices that do not wake the model or echo the summary", async () => {
    const h = harness({ rows })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(h.generated[0]!.prompt).toContain("[1] user: first")
    expect(h.generated[0]!.prompt).not.toContain("[3] user: second")
    expect(h.storage[ENTRY_KEY]).toEqual({ k: 2, ids: ["u1", "a1"], summary: "SUMMARY BODY" })
    expect(h.synthetics.map((notice) => notice.resume)).toEqual([false, false])
    expect(h.synthetics[0]!.text).toBe("distill: distilling messages 1..2…")
    expect(h.synthetics[1]!.text).toBe("distill: distilled messages 1..2 of 4; messages 3..4 stay verbatim.")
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
    const prompt = h.generated[0]!.prompt
    expect(prompt).toContain("[1] user: fix the login bug")
    expect(prompt).toContain("[2] assistant: Fixed in login.ts.")
    expect(prompt).not.toContain("THINKING ABOUT THE FIX")
  })

  test("passes a message longer than four thousand characters to the summarizer whole", async () => {
    const long = `BEGIN ${"detail ".repeat(1000)}END`
    const h = harness({ rows: [{ id: "u1", type: "user", text: "first" }, { id: "a1", type: "assistant", content: [{ type: "text", text: long }] }, ...rows.slice(2)] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(h.generated[0]!.prompt).toContain(`[2] assistant: ${long}`)
    expect(h.generated[0]!.prompt).not.toContain("truncated")
  })

  test("refuses k values that are not positive integers without generating", async () => {
    const h = harness({ rows })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "soon" } })
    expect(h.generated).toHaveLength(0)
    expect(h.synthetics[0]!.resume).toBe(false)
    expect(h.synthetics[0]!.text).toContain('"soon" is not a count')
    expect(h.emitted).toEqual([["changed", { sessionID: SESSION, status: { phase: "refused", reason: '"soon" is not a count' } }]])
  })
})

describe("/distill distillation retry", () => {
  test("retries a transient provider failure and still stores the entry", async () => {
    const h = harness({ rows, outcomes: [providerError("provider", 500, NETWORK_FAILURE, 0)] })
    await plugin.setup(h.ctx)
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(h.generated).toHaveLength(2)
    expect(h.storage[ENTRY_KEY]).toEqual({ k: 2, ids: ["u1", "a1"], summary: "SUMMARY BODY" })
    expect(h.synthetics.map((notice) => notice.text)).toEqual([
      "distill: distilling messages 1..2…",
      `distill: distilling failed — provider (HTTP 500): ${NETWORK_FAILURE}; retry 2/4 in 0s…`,
      "distill: distilled messages 1..2 of 4; messages 3..4 stay verbatim.",
    ])
    expect(h.synthetics.every((notice) => notice.resume === false)).toBe(true)
  })

  test("gives up after the last attempt, reports it, and leaves context unchanged", async () => {
    const failure = providerError("provider", 500, NETWORK_FAILURE, 0)
    const h = harness({ rows, outcomes: [failure, failure, failure, failure] })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toBe(failure)
    expect(h.generated).toHaveLength(4)
    expect(h.storage[ENTRY_KEY]).toBeUndefined()
    const texts = h.synthetics.map((notice) => notice.text)
    expect(texts).toHaveLength(5)
    expect(texts[1]).toContain("retry 2/4")
    expect(texts[3]).toContain("retry 4/4")
    expect(texts[4]).toBe(`distill: distilling failed after 4 attempts — provider (HTTP 500): ${NETWORK_FAILURE}. Context unchanged.`)
  })

  test("does not retry a failure that cannot succeed on retry", async () => {
    const failure = providerError("invalid_request", 400, "Prompt is too long")
    const h = harness({ rows, outcomes: [failure] })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toBe(failure)
    expect(h.generated).toHaveLength(1)
    expect(h.synthetics[1]!.text).toBe(
      "distill: distilling failed after 1 attempt — invalid_request (HTTP 400): Prompt is too long. Context unchanged.",
    )
  })

  test("does not wait when the provider asks for longer than the retry limit", async () => {
    const failure = providerError("rate_limit", 429, "slow down", 60_000)
    const h = harness({ rows, outcomes: [failure] })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toBe(failure)
    expect(h.generated).toHaveLength(1)
    expect(h.synthetics[1]!.text).toBe(
      "distill: distilling failed — rate_limit (HTTP 429): slow down; the provider asked for a 60s wait, over the 30s retry limit. Context unchanged.",
    )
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

describe("distill-advisor subagent", () => {
  test("is registered as a subagent that may only run the profile script", async () => {
    const h = harness()
    await plugin.setup(h.ctx)
    const advisor = h.agents["distill-advisor"]!
    expect(advisor).toMatchObject({ name: "Distill Advisor", mode: "subagent" })
    expect(advisor.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "external_directory", resource: "*", effect: "allow" },
      { action: "shell", resource: expect.stringMatching(/^bun .*\/advisor\/profile\.ts \*$/), effect: "allow" },
    ])
    expect(advisor.system).toContain("--procedure")
    expect(advisor.system).toContain("advisor/profile.ts")
    expect(advisor.system).not.toContain("procedure.md")
  })
})

describe("status rpc", () => {
  const phases = (h: ReturnType<typeof harness>): Status[] => h.emitted.map(([, data]) => (data as { status: Status }).status)
  const targets = (h: ReturnType<typeof harness>) => h.emitted.map(([name, data]) => [name, (data as { sessionID: string }).sessionID])

  test("answers from the stored entry and announces each phase of a run", async () => {
    const stored = harness({ stored: { [ENTRY_KEY]: { k: 2, ids: ["u1", "a1"], summary: "SUMMARY BODY" } } })
    await plugin.setup(stored.ctx)
    expect(await stored.status(SESSION)).toEqual({ status: { phase: "distilled", k: 2 } })

    const failure = providerError("provider", 500, NETWORK_FAILURE, 0)
    const h = harness({ rows, outcomes: [failure] })
    await plugin.setup(h.ctx)
    expect(await h.status(SESSION)).toEqual({})
    await h.execute()({ sessionID: SESSION, prompt: { text: "2" } })
    expect(phases(h)).toEqual([
      { phase: "distilling", k: 2 },
      { phase: "retry", attempt: 2, attempts: 4 },
      { phase: "distilled", k: 2 },
    ])
    expect(targets(h)).toEqual([
      ["changed", SESSION],
      ["changed", SESSION],
      ["changed", SESSION],
    ])
    expect(await h.status(SESSION)).toEqual({ status: { phase: "distilled", k: 2 } })
  })

  test("reports a run that gave up and a summary that is no longer in the context", async () => {
    const failure = providerError("invalid_request", 400, "Prompt is too long")
    const h = harness({ rows, outcomes: [failure] })
    await plugin.setup(h.ctx)
    await expect(h.execute()({ sessionID: SESSION, prompt: { text: "2" } })).rejects.toBe(failure)
    expect(phases(h)).toEqual([{ phase: "distilling", k: 2 }, { phase: "failed" }])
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
    expect(phases(h)).toEqual([{ phase: "refused", reason: '"soon" is not a count' }])
    await h.execute()({ sessionID: SESSION, prompt: { text: "4" } })
    expect(phases(h)).toEqual([
      { phase: "refused", reason: '"soon" is not a count' },
      { phase: "refused", reason: "nothing to distill: session has 4 messages" },
    ])
    expect(h.synthetics).toHaveLength(2)
    expect(await h.status(SESSION)).toEqual({ status: { phase: "refused", reason: "nothing to distill: session has 4 messages" } })
  })

  test("narrows the wire to well-formed statuses only", () => {
    expect(parseStatus({ phase: "distilling", k: 12 })).toEqual({ phase: "distilling", k: 12 })
    expect(parseStatus({ phase: "retry", attempt: 2, attempts: 4 })).toEqual({ phase: "retry", attempt: 2, attempts: 4 })
    expect(parseStatus({ phase: "distilled", k: 0 })).toEqual({ phase: "distilled", k: 0 })
    expect(parseStatus({ phase: "failed" })).toEqual({ phase: "failed" })
    expect(parseStatus({ phase: "not-in-context" })).toEqual({ phase: "not-in-context" })
    expect(parseStatus({ phase: "refused", reason: "nothing to distill: session has 4 messages" })).toEqual({
      phase: "refused",
      reason: "nothing to distill: session has 4 messages",
    })
    for (const malformed of [
      undefined,
      null,
      "compacted",
      {},
      { phase: "compacted" },
      { phase: "summarizing", k: "1" },
      { phase: "distilling", k: "1" },
      { phase: "distilling", k: -1 },
      { phase: "retry", attempt: 1 },
      { phase: "refused" },
      { phase: "refused", reason: " " },
      { phase: "refused", reason: 7 },
      { phase: "unknown" },
    ])
      expect(parseStatus(malformed)).toBeUndefined()
    expect(parseReply({ status: { phase: "distilled", k: 3 } })).toEqual({ phase: "distilled", k: 3 })
    expect(parseReply({})).toBeUndefined()
    expect(parseChange({ sessionID: SESSION, status: { phase: "failed" } })).toEqual({ sessionID: SESSION, status: { phase: "failed" } })
    expect(parseChange({ status: { phase: "failed" } })).toBeUndefined()
    expect(parseChange({ sessionID: SESSION, status: { phase: "botched" } })).toBeUndefined()
  })

  test("formats each phase and marks the ones that need attention", () => {
    const statuses: Status[] = [
      { phase: "distilling", k: 12 },
      { phase: "retry", attempt: 2, attempts: 4 },
      { phase: "distilled", k: 12 },
      { phase: "failed" },
      { phase: "not-in-context" },
      { phase: "refused", reason: "nothing to distill: session has 4 messages" },
    ]
    expect(statuses.map(formatStatus)).toEqual([
      "distilling 1–12…",
      "retry 2/4…",
      "1–12 distilled",
      "failed · context unchanged",
      "distilled messages not in context",
      "refused · nothing to distill: session has 4 messages",
    ])
    expect(statuses.filter((status) => ALERTING.has(status.phase)).map(formatStatus)).toEqual([
      "failed · context unchanged",
      "distilled messages not in context",
      "refused · nothing to distill: session has 4 messages",
    ])
  })
})
