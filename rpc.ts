import { Rpc } from "@opencode/plugin/rpc"
import { PHASES } from "./status.ts"

const count = { type: "number" } as const

const status = {
  type: "object",
  properties: { phase: { type: "string", enum: PHASES }, k: count, attempt: count, attempts: count, reason: { type: "string" } },
  required: ["phase"],
  additionalProperties: false,
} as const

const session = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

export const StatusRpc = Rpc.define({
  id: "interpolate",
  methods: {
    status: {
      input: session,
      output: { type: "object", properties: { status }, required: [], additionalProperties: false },
    },
  },
  events: {
    changed: {
      schema: { type: "object", properties: { sessionID: { type: "string" }, status }, required: ["sessionID", "status"], additionalProperties: false },
    },
  },
})
