import { Database } from "bun:sqlite"

type SessionRow = { seq: number; type: string; id: string; data: string }
type HookMessage = { seq: number; id?: string; role: string }
type Run = { k: number; total: number; interpolatingSeq: number; interpolatedSeq: number; interpolatedIds: string[] }

const DEFAULT_DATABASE = `${process.env.HOME}/.local/share/opencode/opencode.db`
const STORAGE_PLUGIN_PREFIX = [..."interpolate"]
  .map((char) => char.charCodeAt(0).toString(16).padStart(4, "0"))
  .join("")
const DISTILLING = /^(?:interpolate|distill): (?:interpolating|distilling) messages 1\.\.(\d+)/
const DISTILLED = /^(?:interpolate|distill): (?:interpolated|distilled) messages 1\.\.(\d+) of (\d+)/

const [sessionID, databasePath = DEFAULT_DATABASE] = process.argv.slice(2)
if (!sessionID) {
  console.error("usage: bun lab/verify.ts <sessionID> [opencode.db]")
  process.exit(2)
}

const db = new Database(databasePath, { readonly: true })

const rows = db.query("SELECT seq, type, id, data FROM session_message WHERE session_id = ? ORDER BY seq").all(
  sessionID,
) as SessionRow[]
if (rows.length === 0) {
  console.error(`no messages for ${sessionID} in ${databasePath}`)
  process.exit(2)
}

const toolCalls = new Map<string, number>()
const parts = db
  .query("SELECT message_id, data FROM session_part WHERE session_id = ? AND type = 'tool'")
  .all(sessionID) as { message_id: string; data: string }[]
for (const part of parts) {
  if (JSON.parse(part.data).executed === true) continue
  toolCalls.set(part.message_id, (toolCalls.get(part.message_id) ?? 0) + 1)
}

const hookMessages = (upToSeq: number): HookMessage[] => {
  const messages: HookMessage[] = []
  for (const row of rows) {
    if (row.seq > upToSeq) break
    if (row.type === "idle" || row.type === "agent-switched") continue
    if (row.type === "assistant") {
      messages.push({ seq: row.seq, id: row.id, role: "assistant" })
      for (let i = 0; i < (toolCalls.get(row.id) ?? 0); i += 1) messages.push({ seq: row.seq, role: "tool" })
      continue
    }
    const role = row.type === "user" || row.type === "synthetic" ? "user" : row.type
    messages.push({ seq: row.seq, id: row.id, role })
  }
  return messages
}

const promptTokens = (row: SessionRow): number => {
  const tokens = JSON.parse(row.data).tokens ?? {}
  return (tokens.input ?? 0) + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0)
}

const runs: Run[] = []
let pending: { k: number; interpolatingSeq: number } | undefined
for (const row of rows) {
  if (row.type !== "synthetic") continue
  const text: string = JSON.parse(row.data).text ?? ""
  const interpolating = DISTILLING.exec(text)
  if (interpolating) {
    pending = { k: Number(interpolating[1]), interpolatingSeq: row.seq }
    continue
  }
  const interpolated = DISTILLED.exec(text)
  if (!interpolated || !pending) continue
  const started = pending
  const interpolatedIds = rows
    .filter((candidate) => candidate.seq < started.interpolatingSeq)
    .slice(0, started.k)
    .map((candidate) => candidate.id)
  runs.push({
    k: Number(interpolated[1]),
    total: Number(interpolated[2]),
    interpolatingSeq: started.interpolatingSeq,
    interpolatedSeq: row.seq,
    interpolatedIds,
  })
  pending = undefined
}

const leaked = (messages: HookMessage[], cut: number, interpolated: Set<string>) =>
  messages.slice(cut).filter((message) => message.id !== undefined && interpolated.has(message.id)).length

const rowsKept = (messages: HookMessage[], cut: number) =>
  new Set(messages.slice(cut).map((message) => message.seq)).size

const fmt = (value: number) => value.toLocaleString("en-US")

console.log(`session ${sessionID}: ${fmt(rows.length)} stored rows, ${runs.length} interpolate runs`)
console.log()
console.log("  #     k    rows  prompt before   prompt after | old slice(k)        | id anchor")
console.log("                               (observed)        | kept   leaked      | kept   leaked  rows")

let failures = 0
runs.forEach((run, index) => {
  const before = rows.findLast((row) => row.type === "assistant" && row.seq < run.interpolatingSeq)
  const after = rows.find((row) => row.type === "assistant" && row.seq > run.interpolatedSeq)
  const messages = hookMessages(run.interpolatedSeq)
  const interpolated = new Set(run.interpolatedIds)

  const oldBailed = messages.length <= run.k
  const oldKept = oldBailed ? 0 : messages.length - run.k
  const oldLeaked = oldBailed ? leaked(messages, 0, interpolated) : leaked(messages, run.k, interpolated)

  const last = messages.findLastIndex((message) => message.id !== undefined && interpolated.has(message.id))
  let cut = last + 1
  while (cut < messages.length && messages[cut].role === "tool") cut += 1
  const newKept = messages.length - cut
  const newLeaked = leaked(messages, cut, interpolated)
  if (newLeaked !== 0) failures += 1

  console.log(
    `  ${String(index + 1).padStart(2)}  ${fmt(run.k).padStart(5)}  ${fmt(run.total).padStart(6)}` +
      `  ${before ? fmt(promptTokens(before)).padStart(13) : "            -"}   ${after ? fmt(promptTokens(after)).padStart(13) : "            -"}` +
      ` | ${oldBailed ? "     bailed" : fmt(oldKept).padStart(6)}  ${fmt(oldLeaked).padStart(7)}` +
      ` | ${fmt(newKept).padStart(5)}  ${fmt(newLeaked).padStart(7)}  ${fmt(rowsKept(messages, cut)).padStart(5)}`,
  )
})

const readEntry = db.query("SELECT value FROM kv WHERE key = ?")
const stored = readEntry.get(`plugin:${STORAGE_PLUGIN_PREFIX}:interpolate:${sessionID}`) as { value: string } | null
const storedEntry = stored ? (JSON.parse(stored.value) as { k?: number; ids?: string[] }) : undefined
const anchored = Array.isArray(storedEntry?.ids)

console.log()
console.log(`stored entry: ${storedEntry ? `k=${storedEntry.k}, ${anchored ? `${storedEntry.ids?.length} id anchors` : "no id anchors (legacy; migrated on first request)"}` : "none"}`)
console.log(`id anchor leak check: ${failures === 0 ? "PASS" : "FAIL"} (${runs.length - failures}/${runs.length} runs leave no interpolated message in context)`)
process.exit(failures === 0 ? 0 : 1)
