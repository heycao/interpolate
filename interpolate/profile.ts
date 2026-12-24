import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export type Part = {
  type?: string
  text?: string
  name?: string
  state?: { input?: Record<string, unknown>; content?: Array<{ type?: string; text?: string }> }
}
export type Message = {
  id: string
  type: string
  time?: { created?: number }
  text?: string
  description?: string
  summary?: string
  reason?: string
  status?: string
  metadata?: { recent?: string }
  content?: Part[]
  finish?: string | null
  outcome?: string
}
export type Turn = {
  index: number
  first: number
  last: number
  tok: number
  cum: number
  bgStarted: number
  bgDelivered: number
  asked: boolean
  finish: string
  outcome: string
  gapHours?: number
  openerHead: string
  agentTail: string
}
export type Session = {
  messages: Message[]
  tokens: number[]
  cum: number[]
  turns: Turn[]
  interpolated?: { k: number; at: number }
  compaction: number
}

const CUT = /^(?:interpolate|distill|compactk): (?:interpolated|distilled|compacted) messages 1\.\.(\d+) of (\d+)/
const RESULT = /^<(?:background-result|shell|subagent)\b/
const OPENERS = new Set(["user", "synthetic", "compaction"])
const OUTCOMES = { succeeded: "ok", failed: "failed", interrupted: "interrupted" }
const SNIPPET = 90
const TEXT_LIMIT = 1500
const GAP_MS = 30 * 60 * 1000
const USAGE = "usage: bun profile.ts --procedure | bun profile.ts [<sessionID>] [--last <turns>|all] [--text <from>-<to>]"
export const TARGET_DIR = join("/tmp/opencode", "interpolate-target")

export const recordedSession = (jobID: string | undefined): string | undefined => {
  if (!jobID || !/^[\w-]+$/.test(jobID)) return
  const path = join(TARGET_DIR, jobID)
  if (!existsSync(path)) return
  const id = readFileSync(path, "utf8").trim()
  return /^[\w-]+$/.test(id) ? id : undefined
}

export const chosenSession = (argv: readonly string[], jobID: string | undefined): string | undefined => {
  const recorded = recordedSession(jobID)
  const typed = argv[0] && !argv[0].startsWith("-") ? argv[0] : undefined
  return recorded ?? typed
}

const chars = (value: unknown) => (typeof value === "string" ? value.length : (JSON.stringify(value) ?? "").length)

export const weight = (message: Message): number => {
  if (message.type === "assistant") {
    return (message.content ?? []).reduce((sum, part) => {
      if (part.type === "tool") {
        return sum + chars(part.state?.input) + (part.state?.content ?? []).reduce((inner, item) => inner + (item.text?.length ?? 0), 0)
      }
      return sum + (part.text?.length ?? 0)
    }, 0)
  }
  if (message.type === "compaction") return (message.summary?.length ?? 0) + (message.metadata?.recent?.length ?? 0)
  return message.text?.length ?? 0
}

export const ownText = (message: Message): string =>
  message.type === "assistant"
    ? (message.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n")
    : message.type === "compaction"
      ? (message.summary ?? "")
      : (message.text ?? "")

const flatten = (text: string) => text.replace(/\s+/g, " ").trim()

const head = (text: string) => {
  const flat = flatten(text)
  return flat.length <= SNIPPET ? flat : `${flat.slice(0, SNIPPET)}…`
}

const tail = (text: string) => {
  const flat = flatten(text)
  return flat.length <= SNIPPET ? flat : `…${flat.slice(-SNIPPET)}`
}

const tok = (text: string) => Math.ceil(text.length / 4)

const attribute = (text: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(text)?.[1]

const openerHead = (message: Message) => {
  const text = (message.text ?? "").trimStart()
  if (message.type === "compaction") {
    const kind = [message.reason, message.status].filter(Boolean).join(", ")
    return `native compaction (${kind}): summary ~${tok(message.summary ?? "")} tok, recent tail ~${tok(message.metadata?.recent ?? "")} tok`
  }
  if (!RESULT.test(text)) return head(text)
  return `← background result: ${head(message.description ?? attribute(text, "command") ?? attribute(text, "description") ?? text)}`
}

export const group = (messages: Message[]): Session => {
  const tokens = messages.map((message) => Math.ceil(weight(message) / 4))
  const cum: number[] = []
  messages.forEach((_, at) => void (cum[at] = (cum[at - 1] ?? 0) + (tokens[at] ?? 0)))
  let interpolated: Session["interpolated"]
  const turns: Turn[] = []
  let count = 0
  messages.forEach((message, at) => {
    const index = at + 1
    const opens = OPENERS.has(message.type)
    let turn = turns.at(-1)
    if (opens || !turn) {
      const now = message.time?.created
      const before = messages[at - 1]?.time?.created
      const gap = now !== undefined && before !== undefined ? now - before : 0
      turn = {
        index: opens ? (count += 1) : 0,
        first: index,
        last: index,
        tok: 0,
        cum: 0,
        bgStarted: 0,
        bgDelivered: 0,
        asked: false,
        finish: "-",
        outcome: "-",
        gapHours: gap >= GAP_MS ? Math.round(gap / 3_600_000) : undefined,
        openerHead: "",
        agentTail: "",
      }
      turns.push(turn)
    }
    turn.last = index
    turn.tok += tokens[at] ?? 0
    turn.cum = cum[at] ?? 0
    if (opens) turn.openerHead = openerHead(message)
    if (message.type === "assistant") {
      for (const part of message.content ?? []) {
        if (part.type !== "tool") continue
        if (part.name === "subagent" || part.name === "task" || part.state?.input?.background === true) turn.bgStarted += 1
        if ((part.name ?? "").toLowerCase().includes("question")) turn.asked = true
      }
      if (message.finish) turn.finish = message.finish
      if (ownText(message).trim()) turn.agentTail = tail(ownText(message))
    }
    if (message.type === "idle" && message.outcome) turn.outcome = OUTCOMES[message.outcome as keyof typeof OUTCOMES] ?? message.outcome
    if (message.type !== "compaction" && RESULT.test((message.text ?? "").trimStart())) turn.bgDelivered += 1
    const notice = CUT.exec(message.text ?? "")
    if (notice) interpolated = { k: Number(notice[1]), at: index }
  })
  return { messages, tokens, cum, turns, interpolated, compaction: messages.findIndex((message) => message.type === "compaction") + 1 }
}

const main = () => {
  const argv = process.argv.slice(2)
  if (argv.includes("--procedure")) {
    console.log(readFileSync(fileURLToPath(new URL("procedure.md", import.meta.url)), "utf8"))
    return
  }
  const typed = argv[0] && !argv[0].startsWith("-") ? argv[0] : undefined
  const sessionID = chosenSession(argv, process.env.OPENCODE_SESSION_ID)
  const rest = typed ? argv.slice(1) : argv
  const value = (flag: string) => {
    const at = rest.indexOf(flag)
    return at === -1 ? undefined : rest[at + 1]
  }
  const last = value("--last") ?? "40"
  const textRange = value("--text")
  if (!sessionID || !/^[\w-]+$/.test(sessionID) || (value("--last") && !/^(\d+|all)$/.test(last))) {
    console.error(USAGE)
    process.exit(2)
  }

  const openCode =
    (process.env.PATH ?? "")
      .split(":")
      .map((dir) => join(dir, "opencode"))
      .find((path) => existsSync(path)) ?? join(homedir(), ".opencode", "bin", "opencode")

  const run = Bun.spawnSync([openCode, "api", "get", `/api/session/${sessionID}/context`])
  if (run.exitCode !== 0) {
    console.error(`profile: cannot read session ${sessionID}: ${run.stderr.toString().trim()}`)
    process.exit(1)
  }
  const reply = JSON.parse(run.stdout.toString()) as { data?: Message[] }
  if (!Array.isArray(reply.data)) {
    console.error(`profile: unexpected reply for session ${sessionID}: ${run.stdout.toString().trim().slice(0, 200)}`)
    process.exit(1)
  }
  const session = group(reply.data)
  const { messages, cum, turns } = session

  if (textRange) {
    const range = /^(\d+)-(\d+)$/.exec(textRange)
    if (!range) {
      console.error(USAGE)
      process.exit(2)
    }
    const from = Math.max(1, Number(range[1]))
    const to = Math.min(messages.length, Number(range[2]))
    console.log(`session ${sessionID}: messages #${from}–${to} of ${messages.length} in the live context`)
    messages.slice(from - 1, to).forEach((message, offset) => {
      const index = from + offset
      const body = ownText(message).trim()
      const kept = !body || body.length <= TEXT_LIMIT ? body : message.type === "assistant" ? `…${body.slice(-TEXT_LIMIT)}` : `${body.slice(0, TEXT_LIMIT)}…`
      const flag = message.type === "assistant" && message.finish ? ` [${message.finish}]` : message.type === "idle" ? ` [${message.outcome ?? ""}]` : ""
      console.log(`\n#${index} ${message.type} ${message.id}${flag}`)
      console.log(kept || "(no text)")
    })
    process.exit(0)
  }

  const listed = turns.filter((turn) => turn.index > 0)
  const shown = last === "all" ? listed : listed.slice(-Math.max(1, Number(last)))

  console.log(
    `session ${sessionID}: ${messages.length} messages in the live context (the list /interpolate acts on), ~${cum.at(-1) ?? 0} tok, ${listed.length} turns`,
  )
  console.log(
    `already interpolated: ${
      session.interpolated
        ? `messages 1..${session.interpolated.k} (notice at #${session.interpolated.at}; ~${cum[session.interpolated.k - 1] ?? 0} tok of them are summarized, so savings count from message ${session.interpolated.k + 1})`
        : "none"
    }`,
  )
  if (session.compaction) {
    console.log(
      session.compaction === 1
        ? "native compaction at #1: every k covers it, so /interpolate has no safe k in this session"
        : `native compaction at #${session.compaction}: k must stay below it`,
    )
  }
  if (shown.length && shown[0].first > 1) {
    const before = cum[shown[0].first - 2] ?? 0
    console.log(`msgs 1–${shown[0].first - 1}: ${listed.length - shown.length} earlier turns not listed, ~${before} tok (list them with --last all)`)
  }
  console.log("\nturn  msgs         ~tok     cum  end         flags              opener → agent's last words")
  for (const turn of shown) {
    const flags = [
      turn.gapHours ? `gap ${turn.gapHours}h` : "",
      turn.bgStarted || turn.bgDelivered ? `bg +${turn.bgStarted} ←${turn.bgDelivered}` : "",
      turn.asked ? "asked" : "",
    ].filter(Boolean)
    console.log(
      `${String(turn.index).padStart(4)}  ${`${turn.first}–${turn.last}`.padEnd(12)}${String(turn.tok).padStart(6)}  ${String(turn.cum).padStart(7)}  ${`${turn.finish}·${turn.outcome}`.padEnd(11)}  ${flags.join(", ").padEnd(18)}${turn.openerHead} → ${turn.agentTail || "∅"}`,
    )
  }
}

if (import.meta.main) main()
