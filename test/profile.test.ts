import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "bun:test"
import { TARGET_DIR, chosenSession, group, weight, type Message } from "../interpolate/profile.ts"

const assistant = (id: string, content: Message["content"], finish: string): Message => ({ id, type: "assistant", content, finish })
const user = (id: string, text: string, created = 0): Message => ({ id, type: "user", text, time: { created } })

describe("recorded session", () => {
  test("uses the recorded id and ignores a shorter one typed on the command line", () => {
    const job = "ses_job_record"
    mkdirSync(TARGET_DIR, { recursive: true })
    writeFileSync(join(TARGET_DIR, job), "ses_d6cb9e646ffeqg2gs65F9mAXkF\n")
    try {
      expect(chosenSession(["ses_d6cb9e646ffeqg2gs65F9mAXk", "--last", "all"], job)).toBe("ses_d6cb9e646ffeqg2gs65F9mAXkF")
      expect(chosenSession(["ses_typed"], "ses_missing")).toBe("ses_typed")
    } finally {
      rmSync(join(TARGET_DIR, job), { force: true })
    }
  })
})

describe("weight", () => {
  test("counts text, reasoning, tool input and tool output of an assistant message", () => {
    const message = assistant("a1", [
      { type: "text", text: "abcd" },
      { type: "reasoning", text: "efgh" },
      { type: "tool", name: "shell", state: { input: { command: "ls -la" }, content: [{ type: "text", text: "0123456789" }] } },
    ], "stop")
    expect(weight(message)).toBe(4 + 4 + `{"command":"ls -la"}`.length + 10)
  })

  test("counts a compaction's summary and recent tail, the text of other messages, and nothing for an idle row", () => {
    expect(weight({ id: "c1", type: "compaction", summary: "abcd", metadata: { recent: "abcdef" } })).toBe(10)
    expect(weight(user("u1", "abcdef"))).toBe(6)
    expect(weight({ id: "i1", type: "idle", outcome: "succeeded" })).toBe(0)
  })
})

describe("group", () => {
  const conversation: Message[] = [
    { id: "s0", type: "system", text: "You are in Plan mode." },
    user("u1", "fix the login bug"),
    assistant("a1", [{ type: "tool", name: "shell", state: { input: { command: "npm test", background: true }, content: [{ type: "text", text: "ok" }] } }], "tool-calls"),
    assistant("a2", [{ type: "text", text: "fixed" }], "stop"),
    { id: "i1", type: "idle", outcome: "succeeded" },
    { id: "s1", type: "system", text: "reminder" },
    { id: "n1", type: "synthetic", text: '<shell id="sh_1" state="completed" command="npm test">ok</shell>' },
    assistant("a3", [{ type: "tool", name: "question", state: { input: { questions: [] }, content: [] } }], "stop"),
    { id: "i2", type: "idle", outcome: "interrupted" },
  ]

  test("starts a turn at each user, synthetic and compaction message and folds other rows into the turn before them", () => {
    const { turns } = group(conversation)
    expect(turns.map((turn) => [turn.index, turn.first, turn.last])).toEqual([
      [0, 1, 1],
      [1, 2, 6],
      [2, 7, 9],
    ])
  })

  test("records how each turn ended, the background work it started or received, and whether it asked", () => {
    const { turns } = group(conversation)
    expect(turns[1]).toMatchObject({ bgStarted: 1, bgDelivered: 0, asked: false, finish: "stop", outcome: "ok", agentTail: "fixed" })
    expect(turns[2]).toMatchObject({ bgStarted: 0, bgDelivered: 1, asked: true, finish: "stop", outcome: "interrupted", openerHead: "← background result: npm test" })
  })

  test("accumulates message weights from the first message and flags an idle gap of thirty minutes or more", () => {
    const { turns, cum } = group(conversation)
    expect(turns[1].cum).toBe(cum[5])
    expect(group([user("u1", "first", 0), user("u2", "second", 2 * 3_600_000)]).turns[1].gapHours).toBe(2)
    expect(group([user("u1", "first", 0), user("u2", "second", 29 * 60_000)]).turns[1].gapHours).toBeUndefined()
  })

  test("reads the interpolated prefix from the last notice and places a native compaction", () => {
    const interpolated = group([
      user("u1", "go"),
      { id: "n1", type: "synthetic", text: "interpolate: interpolated messages 1..12 of 40; messages 13..40 stay verbatim." },
      { id: "n2", type: "synthetic", text: "interpolate: interpolated messages 1..30 of 60; messages 31..60 stay verbatim." },
    ])
    expect(interpolated.interpolated).toEqual({ k: 30, at: 3 })
    expect(interpolated.compaction).toBe(0)

    const legacy = group([{ id: "n1", type: "synthetic", text: "distill: distilled messages 1..12 of 40; messages 13..40 stay verbatim." }])
    expect(legacy.interpolated).toEqual({ k: 12, at: 1 })

    const compacted = group([{ id: "c1", type: "compaction", reason: "manual", status: "completed", summary: "abcd", metadata: { recent: "abcdef" } }, { id: "i1", type: "idle", outcome: "succeeded" }])
    expect(compacted.compaction).toBe(1)
    expect(compacted.turns[0]).toMatchObject({ index: 1, first: 1, last: 2, openerHead: "native compaction (manual, completed): summary ~1 tok, recent tail ~2 tok" })
  })
})
