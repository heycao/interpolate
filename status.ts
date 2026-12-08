export type Status =
  | { phase: "summarizing"; k: number }
  | { phase: "retry"; attempt: number; attempts: number }
  | { phase: "compacted"; k: number }
  | { phase: "failed" }
  | { phase: "not-in-context" }

export const PHASES = ["summarizing", "retry", "compacted", "failed", "not-in-context"] as const

export const ALERTING = new Set<Status["phase"]>(["failed", "not-in-context"])

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined

const count = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0

export function parseStatus(value: unknown): Status | undefined {
  const field = record(value)
  if (!field) return undefined
  switch (field.phase) {
    case "summarizing":
      return count(field.k) ? { phase: "summarizing", k: field.k } : undefined
    case "retry":
      return count(field.attempt) && count(field.attempts) ? { phase: "retry", attempt: field.attempt, attempts: field.attempts } : undefined
    case "compacted":
      return count(field.k) ? { phase: "compacted", k: field.k } : undefined
    case "failed":
      return { phase: "failed" }
    case "not-in-context":
      return { phase: "not-in-context" }
    default:
      return undefined
  }
}

export function parseReply(value: unknown): Status | undefined {
  const field = record(value)
  return field && parseStatus(field.status)
}

export function parseChange(value: unknown): { sessionID: string; status: Status } | undefined {
  const field = record(value)
  if (!field || typeof field.sessionID !== "string") return undefined
  const status = parseStatus(field.status)
  return status && { sessionID: field.sessionID, status }
}

export function formatStatus(status: Status): string {
  switch (status.phase) {
    case "summarizing":
      return `summarizing 1–${status.k}…`
    case "retry":
      return `retry ${status.attempt}/${status.attempts}…`
    case "compacted":
      return `1–${status.k} compacted`
    case "failed":
      return "failed · context unchanged"
    case "not-in-context":
      return "summary not in context"
  }
}
