import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { Agent, Plugin } from "@opencode/plugin"
import { StatusRpc } from "./rpc.ts"
import type { Status } from "./status.ts"

const ANCHOR_START = "You MUST use this format for your response"
const ANCHOR_END = "Do not mention the summary process or that context was compacted."
const STORAGE_PREFIX = "distill:"

const FALLBACK_SUMMARY_PROMPT = [
  ANCHOR_START,
  " (you may omit sections that aren't applicable). Do not include the <template> tags in your response.",
  "<template>",
  "## Objective",
  "- [one or two brief sentences describing what the user is trying to accomplish]",
  "",
  "## Requirements",
  "- [constraints, preferences, requirements, and scope boundaries stated by the user, or \"(none)\"]",
  "",
  "## Decisions",
  "- [decisions already made and why, or \"(none)\"]",
  "",
  "## Work State",
  "Break the objective into smaller goals and report which are completed, which are being worked on, and which are blocked.",
  "### Completed",
  "- [goals that have been completed; otherwise \"(none)\"]",
  "",
  "### Active",
  "- [goals currently being worked on; otherwise \"(none)\"]",
  "",
  "### Blocked",
  "- [anything blocking progress, and why; otherwise \"(none)\"]",
  "",
  "## Next Move",
  "1. [ordered list of next actions, or \"(none)\"]",
  "",
  "## Relevant Files",
  "List the files and directories, other than the current working directory, that another agent would need to open to continue this work. Include at most 15, most important first. Do not list every file that was read or changed. Include paths outside the current working directory when relevant. If none, write \"(none)\".",
  "- `[file or directory path]`: [brief reason it matters]",
  "",
  "## Important Context",
  "- [facts the next agent cannot continue without and cannot easily find on its own; or \"(none)\"]",
  "</template>",
  "",
  "Rules:",
  "- Keep each section concise. Use terse, single-line bullets, not prose paragraphs or nested lists.",
  "- Prefer short references over detailed restatement. It is fine to leave out information the next agent can recover from the code or the files listed above.",
  "- Preserve exact file paths, symbols, commands, error strings, URLs, and identifiers.",
  "- Carry forward only user questions or requests that remain unanswered or require further action. Do not repeat ones that newer history has answered or resolved. Preserve exact wording when carrying one forward.",
  "- Preserve consequential workflow state, including whether changes are uncommitted, committed, pushed, under review, or merged.",
  "- Do not mention the summary process or that context was compacted.",
].join("\n")

type Entry = { k: number; ids: string[]; summary: string }
type LegacyEntry = { k: number; summary: string }
type StoredEntry = Entry | LegacyEntry

const DISTILLOR = "distillor"
const SUMMARIZE_JOB = "DISTILLOR JOB: summarize"
const SUMMARY_HEADING = "## Objective"
const FENCE = /^```[^\n]*\n([\s\S]*?)\n```$/
const FAIR_USAGE = "Fair Usage Policy"
const TRANSIENT = new Set(["rate_limit", "overloaded", "provider", "transport", "unusable"])
const MAX_ATTEMPTS = 4
const MAX_UNUSABLE_ATTEMPTS = 2
const BASE_DELAY_MS = 2_000
const MAX_DELAY_MS = 30_000
const DISTILLOR_LIMIT_MINUTES = 10

type RetryPlan = { delayMs: number; attempts: number } | { requestedMs: number }
type RetryHooks = {
  onRetry: (info: { attempt: number; attempts: number; delayMs: number; error: unknown }) => Promise<unknown>
  onGiveUp: (info: { attempts: number; requestedMs?: number; error: unknown }) => Promise<unknown>
}

type FailureFields = { label?: unknown; reason?: unknown; status?: unknown; retryAfterMs?: unknown; message?: unknown }

const failureFields = (error: unknown): FailureFields =>
  typeof error === "object" && error !== null ? (error as FailureFields) : {}

const planRetry = (error: unknown, attempt: number): RetryPlan | undefined => {
  const { reason, status, retryAfterMs, message } = failureFields(error)
  const attempts = reason === "unusable" ? MAX_UNUSABLE_ATTEMPTS : MAX_ATTEMPTS
  const transient = (typeof reason === "string" && TRANSIENT.has(reason)) || (typeof status === "number" && status >= 500)
  if (!transient || attempt >= attempts) return undefined
  if (typeof message === "string" && message.includes(FAIR_USAGE)) return undefined
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)) {
    return retryAfterMs <= MAX_DELAY_MS ? { delayMs: retryAfterMs, attempts } : { requestedMs: retryAfterMs }
  }
  return { delayMs: Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS), attempts }
}

const describeFailure = (error: unknown): string => {
  const { label, reason, status, message } = failureFields(error)
  const cause = typeof label === "string" ? label : typeof reason === "string" ? reason : "unknown error"
  const detail = typeof status === "number" ? ` (HTTP ${status})` : ""
  const text = typeof message === "string" && message.trim() ? `: ${message.trim()}` : ""
  return `${cause}${detail}${text}`
}

const seconds = (ms: number) => `${ms / 1000}s`

export const withRetry = async <T>(
  run: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  hooks: RetryHooks,
): Promise<T> => {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run()
    } catch (error) {
      const plan = planRetry(error, attempt)
      if (!plan || "requestedMs" in plan) {
        await hooks.onGiveUp({ attempts: attempt, requestedMs: plan && "requestedMs" in plan ? plan.requestedMs : undefined, error })
        throw error
      }
      await hooks.onRetry({ attempt: attempt + 1, attempts: plan.attempts, delayMs: plan.delayMs, error })
      await sleep(plan.delayMs)
    }
  }
}

function serialize(messages: ReadonlyArray<unknown>): string {
  const lines: string[] = []
  let index = 0
  for (const message of messages) {
    index += 1
    const record = message as { role?: string; type?: string; content?: unknown; text?: string }
    const role = record.role ?? record.type ?? "message"
    const text = extractText(record)
    if (!text.trim()) continue
    lines.push(`[${index}] ${role}: ${text}`)
  }
  return lines.join("\n\n")
}

function extractText(record: { content?: unknown; text?: string }): string {
  if (typeof record.text === "string" && record.text.trim()) return record.text
  const content = record.content
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const p = part as { type?: string; text?: string }
        return p.type === "text" ? (p.text ?? "") : ""
      })
      .filter(Boolean)
      .join("\n")
  }
  return ""
}

const failure = (label: string, reason: string, message: string, extra: { status?: number; retryAfterMs?: number } = {}) =>
  Object.assign(new Error(message), { label, reason, ...extra })

const retryAfterMs = (headers: unknown): number | undefined => {
  const value = (headers as Record<string, unknown> | undefined)?.["retry-after"]
  const seconds = Number(value)
  return value !== undefined && Number.isFinite(seconds) ? seconds * 1_000 : undefined
}

const providerFailure = (error: unknown): Error => {
  const record = (typeof error === "object" && error !== null ? error : {}) as {
    type?: unknown
    status?: unknown
    message?: unknown
    retryAfterMs?: unknown
    response?: { headers?: unknown }
  }
  const type = typeof record.type === "string" ? record.type : "error"
  const wait = typeof record.retryAfterMs === "number" ? record.retryAfterMs : retryAfterMs(record.response?.headers)
  return failure(type, type.replace(/^provider\./, "").replaceAll("-", "_"), typeof record.message === "string" ? record.message : "the provider request failed", {
    ...(typeof record.status === "number" ? { status: record.status } : {}),
    ...(wait !== undefined ? { retryAfterMs: wait } : {}),
  })
}

const within = <T>(pending: Promise<T>, limitMs: number, expired: () => Error): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(expired()), limitMs)
    pending.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })

const unfence = (text: string) => FENCE.exec(text.trim())?.[1] ?? text.trim()

type Reply = { type?: string; text?: string; content?: unknown; error?: unknown; outcome?: string }

function replyOf(messages: ReadonlyArray<unknown>): string {
  const rows = messages as Reply[]
  const answer = rows.findLast((row) => row.type === "assistant")
  const end = rows.findLast((row) => row.type === "idle")
  if (answer?.error) throw providerFailure(answer.error)
  if (!answer) throw end?.error ? providerFailure(end.error) : failure("no reply", "no_reply", "the summarizer returned no reply")
  if (end?.outcome && end.outcome !== "succeeded") throw failure("interrupted", "interrupted", "the summarizer stopped before it finished")
  const text = unfence(extractText(answer))
  if (!text) throw failure("unusable reply", "unusable", "the reply has no text")
  if (!text.includes(SUMMARY_HEADING)) throw failure("unusable reply", "unusable", `the reply has no "${SUMMARY_HEADING}" heading`)
  return text
}

function summarizePrompt(transcript: string, template: string): string {
  return [SUMMARIZE_JOB, "Return the completed summary only: no preamble, no code fences, no commentary, no tool calls.", "", transcript, "", template].join("\n")
}

function extractBuiltinPrompt(storage: {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}): Promise<string> {
  return (async () => {
    const cached = (await storage.get(`${STORAGE_PREFIX}builtin-prompt`)) as { text?: string } | undefined
    if (cached?.text) return cached.text
    let extracted: string | null = null
    const candidates = [process.execPath, "/Users/cmduc/.opencode/bin/opencode"]
    for (const path of candidates) {
      try {
        const raw = readFileSync(path).toString("latin1")
        const start = raw.indexOf(ANCHOR_START)
        const end = raw.indexOf(ANCHOR_END, start)
        if (start === -1 || end === -1) continue
        extracted = raw.slice(start, end + ANCHOR_END.length)
        break
      } catch {}
    }
    const prompt = extracted ?? FALLBACK_SUMMARY_PROMPT
    await storage.set(`${STORAGE_PREFIX}builtin-prompt`, { text: prompt })
    return prompt
  })()
}

export default Plugin.define({
  id: "distill",
  async setup(ctx) {
    const memory = new Map<string, Entry>()
    const warned = new Set<string>()

    const key = (sessionID: string) => `${STORAGE_PREFIX}${sessionID}`

    const notice = (sessionID: string, text: string) => ctx.session.synthetic({ sessionID, text, resume: false })

    const withIDs = async (sessionID: string, stored: StoredEntry): Promise<Entry> => {
      if ("ids" in stored) return stored
      const messages = await ctx.session.context({ sessionID })
      const entry: Entry = { ...stored, ids: messages.slice(0, stored.k).map((message) => message.id) }
      await ctx.storage.set(key(sessionID), entry)
      return entry
    }

    const load = async (sessionID: string): Promise<Entry | undefined> => {
      const hit = memory.get(sessionID)
      if (hit) return hit
      const stored = (await ctx.storage.get(key(sessionID))) as StoredEntry | undefined
      if (!stored) return
      const entry = await withIDs(sessionID, stored)
      memory.set(sessionID, entry)
      return entry
    }

    const states = new Map<string, Status>()

    const rpc = await ctx.rpc.register(StatusRpc, {
      status: async (input) => {
        const { sessionID } = input as { sessionID: string }
        const entry = await load(sessionID)
        const current = states.get(sessionID) ?? (entry && { phase: "distilled" as const, k: entry.k })
        return current ? { status: current } : {}
      },
    })

    const announce = (sessionID: string, status: Status) => {
      states.set(sessionID, status)
      return rpc.events.emit("changed", { sessionID, status })
    }

    await ctx.session.hook("context", (event) => {
      return (async () => {
        const entry = await load(event.sessionID)
        if (!entry) return
        const summarized = new Set(entry.ids)
        const last = event.messages.findLastIndex((message) => message.id !== undefined && summarized.has(message.id))
        if (last === -1) {
          if (warned.has(event.sessionID)) return
          warned.add(event.sessionID)
          await notice(
            event.sessionID,
            `distill: none of the ${entry.ids.length} distilled messages were found in the request; context left unchanged.`,
          )
          await announce(event.sessionID, { phase: "not-in-context" })
          return
        }
        let cut = last + 1
        while (cut < event.messages.length && event.messages[cut].role === "tool") cut += 1
        event.messages = [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `<compacted>\nSummary of this session's first ${entry.k} messages:\n\n${entry.summary}\n</compacted>`,
              },
            ],
          },
          ...event.messages.slice(cut),
        ]
      })()
    })

    const distillor = new URL("./distillor/", import.meta.url)
    const profile = fileURLToPath(new URL("profile.ts", distillor))
    await ctx.agent.transform((editor) => {
      editor.update(DISTILLOR, (agent) => {
        agent.name = Agent.Name.make("Distillor")
        agent.description =
          "Two jobs for OpenCode sessions. Advice: reports where /distill can cut a session at three levels: the smallest cut that summarizes completed jobs only, a balanced cut, and the largest cut that keeps the most recent job verbatim. Use when the user asks how many messages to distill, whether now is a safe moment to distill, or which messages are safe to summarize. Give it the session ID (for the current session, read $OPENCODE_SESSION_ID with a shell command) and the user's question in their words, then relay its report as it is. It never summarizes a session itself: a summary is written only by the /distill <k> command."
        agent.mode = "subagent"
        agent.system = [
          "You are distillor, a read-only assistant for OpenCode sessions. Each prompt names one of two jobs.",
          `Job summarize: the prompt starts with "${SUMMARIZE_JOB}" and holds a transcript followed by a summary template. Return the completed summary only: no preamble, no code fences, no commentary, and no tool calls.`,
          "Job advise: every other prompt. It names a session and the user's question.",
          `First run: bun ${profile} --procedure`,
          "It prints the procedure. Follow it exactly.",
          `The profile script it refers to is run as: bun ${profile} <sessionID> [--last <turns>|all] [--text <from>-<to>]`,
          "Run that command on its own. Running that script is the only action you are allowed.",
          "You cannot ask the user anything. State assumptions in the report instead.",
          "Never summarize a session in the advise job, whatever the prompt asks for: report the levels as usual and tell the user to choose one and run /distill <k>.",
          "Return the finished report as your final answer.",
        ].join("\n\n")
        agent.permissions = [
          { action: "*", resource: "*", effect: "deny" },
          { action: "external_directory", resource: "*", effect: "allow" },
          { action: "shell", resource: `bun ${profile} *`, effect: "allow" },
        ]
      })
    })

    const settle = async (sessionID: string): Promise<ReadonlyArray<unknown>> => {
      const expired = () => failure("timeout", "timeout", `the summarizer did not finish within ${DISTILLOR_LIMIT_MINUTES} minutes`)
      const deadline = Date.now() + DISTILLOR_LIMIT_MINUTES * 60_000
      for (;;) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) throw expired()
        await within(ctx.session.wait({ sessionID }), remaining, expired)
        const messages = await ctx.session.context({ sessionID })
        if ((messages as Reply[]).some((row) => row.type === "assistant" || row.type === "idle")) return messages
      }
    }

    const summarize = async (sessionID: string, k: number, prompt: string): Promise<string> => {
      const session = (await ctx.session.get({ sessionID })) as { model?: { providerID: string; id: string } }
      const job = await ctx.session.create({
        agent: Agent.ID.make(DISTILLOR),
        title: `distillor summary 1..${k}`,
        ...(session.model ? { model: session.model } : {}),
      })
      try {
        await ctx.session.prompt({ sessionID: job.id, text: prompt })
        return replyOf(await settle(job.id))
      } finally {
        await ctx.session.remove({ sessionID: job.id })
      }
    }

    await ctx.command.transform((editor) => {
      editor.add({
        name: "distill",
        description:
          "Distill the first k messages into a summary; keep messages k+1..latest verbatim. Usage: /distill <k>",
        execute: async ({ sessionID, prompt }) => {
          const arg = (prompt.text ?? "").trim()
          const k = Number.parseInt(arg, 10)
          if (!Number.isInteger(k) || k < 1) {
            const reason = arg ? `"${arg}" is not a count` : "pass a message count"
            await notice(sessionID, `distill: ${reason} — /distill <k>`)
            await announce(sessionID, { phase: "refused", reason })
            return
          }
          const messages = await ctx.session.context({ sessionID })
          if (messages.length <= k) {
            const reason = `nothing to distill: session has ${messages.length} messages`
            await notice(sessionID, `distill: nothing to distill — session has ${messages.length} messages (≤ ${k}).`)
            await announce(sessionID, { phase: "refused", reason })
            return
          }
          const head = messages.slice(0, k)
          const jobPrompt = summarizePrompt(serialize(head as ReadonlyArray<unknown>), await extractBuiltinPrompt(ctx.storage))
          await notice(sessionID, `distill: distilling messages 1..${k}…`)
          await announce(sessionID, { phase: "distilling", k })
          const summary = await withRetry(
            () => summarize(sessionID, k, jobPrompt),
            (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
            {
              onRetry: async ({ attempt, attempts, delayMs, error }) => {
                await notice(sessionID, `distill: distilling failed — ${describeFailure(error)}; retry ${attempt}/${attempts} in ${seconds(delayMs)}…`)
                await announce(sessionID, { phase: "retry", attempt, attempts })
              },
              onGiveUp: async ({ attempts, requestedMs, error }) => {
                await notice(
                  sessionID,
                  requestedMs === undefined
                    ? `distill: distilling failed after ${attempts} ${attempts === 1 ? "attempt" : "attempts"} — ${describeFailure(error)}. Context unchanged.`
                    : `distill: distilling failed — ${describeFailure(error)}; the provider asked for a ${seconds(requestedMs)} wait, over the ${seconds(MAX_DELAY_MS)} retry limit. Context unchanged.`,
                )
                await announce(sessionID, { phase: "failed" })
              },
            },
          )
          const entry: Entry = { k, ids: head.map((message) => message.id), summary }
          memory.set(sessionID, entry)
          await ctx.storage.set(key(sessionID), entry)
          await notice(
            sessionID,
            `distill: distilled messages 1..${k} of ${messages.length}; messages ${k + 1}..${messages.length} stay verbatim.`,
          )
          await announce(sessionID, { phase: "distilled", k })
        },
      })
    })
  },
})
