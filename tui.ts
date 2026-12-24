import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { jsx, type JSX } from "@opentui/solid/jsx-runtime"
import { Plugin } from "@opencode/plugin/tui"
import type { Context, SlotClaim } from "@opencode/plugin/tui/context"
import { StatusRpc } from "./rpc.ts"
import { ALERTING, formatStatus, parseChange, parseReply, type Status } from "./status.ts"

type StatusLineProps = { context: Context; sessionID: () => string | undefined }

function StatusLine(props: StatusLineProps): JSX.Element {
  const { context } = props
  const [status, setStatus] = createSignal<Status>()
  let unsubscribe = () => {}
  let refresh = () => {}

  const listen = () => {
    unsubscribe()
    unsubscribe = context.client.rpc(StatusRpc).events.on("changed", (event) => {
      const change = parseChange(event.data)
      if (change && change.sessionID === props.sessionID()) setStatus(change.status)
    })
  }

  createEffect(() => {
    const sessionID = props.sessionID()
    refresh = () => {
      if (props.sessionID() !== sessionID) return
      setStatus(undefined)
      if (!sessionID) return
      void context.client
        .rpc(StatusRpc)
        .status({ sessionID })
        .then(
          (reply) => {
            if (props.sessionID() !== sessionID) return
            const next = parseReply(reply)
            if (next) setStatus(next)
          },
          () => {},
        )
    }
    refresh()
    listen()
  })

  onCleanup(() => unsubscribe())
  onCleanup(
    context.data.on("server.connected", () => {
      listen()
      refresh()
    }),
  )

  const label = createMemo(() => {
    const current = status()
    return current && formatStatus(current)
  })
  const color = () => {
    const current = status()
    return current && ALERTING.has(current.phase) ? context.theme.text.feedback.warning.base : context.theme.text.muted
  }

  return jsx("text", {
    wrapMode: "none",
    get children() {
      return label()
    },
    get fg() {
      return color()
    },
  })
}

const statusLine = (context: Context): SlotClaim<"prompt.footer.status"> => ({
  append: "prompt.footer.status",
  render: (input) => untrack(() => StatusLine({ context, sessionID: () => input.sessionID })),
})

export default Plugin.define({
  id: "interpolate",
  setup: (context) => context.ui.slot(statusLine(context)),
})
