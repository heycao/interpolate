export type Status =
  | { phase: "interpolating"; k: number }
  | { phase: "retry"; attempt: number; attempts: number }
  | { phase: "interpolated"; k: number }
  | { phase: "failed" }
  | { phase: "not-in-context" }
  | { phase: "refused"; reason: string }

export const PHASES = ["interpolating", "retry", "interpolated", "failed", "not-in-context", "refused"] as const

export const ALERTING = new Set<Status["phase"]>(["failed", "not-in-context", "refused"])

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined

const count = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0

const reason = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0

export function parseStatus(value: unknown): Status | undefined {
  const field = record(value)
  if (!field) return undefined
  switch (field.phase) {
    case "interpolating":
      return count(field.k) ? { phase: "interpolating", k: field.k } : undefined
    case "retry":
      return count(field.attempt) && count(field.attempts) ? { phase: "retry", attempt: field.attempt, attempts: field.attempts } : undefined
    case "interpolated":
      return count(field.k) ? { phase: "interpolated", k: field.k } : undefined
    case "failed":
      return { phase: "failed" }
    case "not-in-context":
      return { phase: "not-in-context" }
    case "refused":
      return reason(field.reason) ? { phase: "refused", reason: field.reason } : undefined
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
    case "interpolating":
      return `interpolating 1–${status.k}…`
    case "retry":
      return `retry ${status.attempt}/${status.attempts}…`
    case "interpolated":
      return `1–${status.k} interpolated`
    case "failed":
      return "failed · context unchanged"
    case "not-in-context":
      return "interpolated messages not in context"
    case "refused":
      return `refused · ${status.reason}`
  }
}
