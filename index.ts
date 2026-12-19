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

const RETRYABLE_REASONS = new Set(["rate_limit", "overloaded", "provider"])
const MAX_ATTEMPTS = 4
const BASE_DELAY_MS = 2_000
const MAX_DELAY_MS = 30_000
const MAX_FAILURE_CHARS = 200

type RetryPlan = { delayMs: number } | { requestedMs: number }
type RetryHooks = {
  onRetry: (info: { attempt: number; delayMs: number; error: unknown }) => Promise<unknown>
  onGiveUp: (info: { attempts: number; requestedMs?: number; error: unknown }) => Promise<unknown>
}

const failureFields = (error: unknown): { reason?: unknown; status?: unknown; retryAfterMs?: unknown; message?: unknown } =>
  typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {}

const planRetry = (error: unknown, attempt: number): RetryPlan | undefined => {
  const { reason, retryAfterMs } = failureFields(error)
  if (typeof reason !== "string" || !RETRYABLE_REASONS.has(reason)) return undefined
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)) {
    return retryAfterMs <= MAX_DELAY_MS ? { delayMs: retryAfterMs } : { requestedMs: retryAfterMs }
  }
  return { delayMs: Math.min(BASE_DELAY_MS * 2 ** (attempt - 1), MAX_DELAY_MS) }
}

const describeFailure = (error: unknown): string => {
  const { reason, status, message } = failureFields(error)
  const cause = typeof reason === "string" ? reason : "unknown error"
  const detail = typeof status === "number" ? ` (HTTP ${status})` : ""
  const text = typeof message === "string" && message.trim() ? `: ${message.trim().slice(0, MAX_FAILURE_CHARS)}` : ""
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
      const plan = attempt < MAX_ATTEMPTS ? planRetry(error, attempt) : undefined
      if (!plan || "requestedMs" in plan) {
        await hooks.onGiveUp({ attempts: attempt, requestedMs: plan && "requestedMs" in plan ? plan.requestedMs : undefined, error })
        throw error
      }
      await hooks.onRetry({ attempt: attempt + 1, delayMs: plan.delayMs, error })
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

    const advisor = new URL("./advisor/", import.meta.url)
    const profile = fileURLToPath(new URL("profile.ts", advisor))
    await ctx.agent.transform((editor) => {
      editor.update("distill-advisor", (agent) => {
        agent.name = Agent.Name.make("Distill Advisor")
        agent.description =
          "Reports where /distill can cut a session at three levels: the smallest cut that summarizes completed jobs only, a balanced cut, and the largest cut that keeps the most recent job verbatim. Use when the user asks how many messages to distill, whether now is a safe moment to distill, or which messages are safe to summarize. Give it the session ID (for the current session, read $OPENCODE_SESSION_ID with a shell command) and the user's question in their words, then relay its report as it is."
        agent.mode = "subagent"
        agent.system = [
          "You are distill-advisor, a read-only advisor for OpenCode sessions.",
          "The prompt names a session and the user's question.",
          `First run: bun ${profile} --procedure`,
          "It prints the procedure. Follow it exactly.",
          `The profile script it refers to is run as: bun ${profile} <sessionID> [--last <turns>|all] [--text <from>-<to>]`,
          "Run that command on its own. Running that script is the only action you are allowed.",
          "You cannot ask the user anything. State assumptions in the report instead.",
          "Return the finished report as your final answer.",
        ].join("\n\n")
        agent.permissions = [
          { action: "*", resource: "*", effect: "deny" },
          { action: "external_directory", resource: "*", effect: "allow" },
          { action: "shell", resource: `bun ${profile} *`, effect: "allow" },
        ]
      })
    })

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
          const transcript = serialize(head as ReadonlyArray<unknown>)
          const summaryPrompt = `${transcript}\n\n${await extractBuiltinPrompt(ctx.storage)}`
          const sessionModel = (await ctx.session.get({ sessionID }) as { model?: { providerID: string; id: string } }).model
          await notice(sessionID, `distill: distilling messages 1..${k}…`)
          await announce(sessionID, { phase: "distilling", k })
          const { text } = await withRetry(
            () => ctx.experimental.generate.text({ prompt: summaryPrompt, model: sessionModel }),
            (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
            {
              onRetry: async ({ attempt, delayMs, error }) => {
                await notice(
                  sessionID,
                  `distill: distilling failed — ${describeFailure(error)}; retry ${attempt}/${MAX_ATTEMPTS} in ${seconds(delayMs)}…`,
                )
                await announce(sessionID, { phase: "retry", attempt, attempts: MAX_ATTEMPTS })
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
          const entry: Entry = { k, ids: head.map((message) => message.id), summary: text }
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
