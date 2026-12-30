import { createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js"
import { useConfig } from "../../src/config"
import { useClient } from "../../src/context/client"
import { useData } from "../../src/context/data"
import { reduceSessionRows } from "../../src/routes/session/rows"
import {
  append,
  completePrevious,
  defaultVerbosity,
  groupRefs,
  hasMessage,
  hasPart,
  partitionPending,
  partPath,
  type ActivityItem,
  type AppendPart,
  type PartRef,
  type SessionRow,
} from "../../src/routes/session/grouping/session"

/**
 * The model `createSessionRows` is held to: the same reactions and placement rules, but on a plain array, and every
 * question about the rows (is this part placed, where does the queue start) answered by scanning all of them.
 */
export function createScannedSessionRows(
  sessionID: Accessor<string>,
  activityItem: () => ActivityItem | undefined = () => undefined,
) {
  const data = useData()
  const client = useClient()
  const config = useConfig()
  let rows: SessionRow[] = []
  const revertBoundary = () => data.session.get(sessionID())?.revert?.messageID
  const turnTokens = () => Boolean(config.data.debug?.turn_tokens)
  const verbosity = () => config.data.session?.verbosity ?? defaultVerbosity
  const pendingPermissions = () =>
    new Set(
      (data.session.permission.list(sessionID()) ?? []).flatMap((request) =>
        request.source?.type === "tool" ? [request.source.id] : [],
      ),
    )

  const rebuild = () => {
    const messages = data.session.message.list(sessionID())
    const inputs = new Set(data.session.input.list(sessionID()))
    const pending = data.session.pending.list(sessionID())
    const queued = new Set(
      pending.flatMap((item) => (item.type === "user" && item.delivery === "queue" ? [item.id] : [])),
    )
    const visible = messages.filter((message) => !queued.has(message.id))
    const boundary = revertBoundary()
    const cut = boundary ? visible.findIndex((message) => message.id === boundary) : -1
    const next = reduceSessionRows(
      !boundary ? visible : cut === -1 ? visible.filter((message) => message.id < boundary) : visible.slice(0, cut),
      inputs,
      turnTokens(),
      verbosity(),
      activityItem(),
    )
    partitionPending(next, pendingPermissions())
    const position = next.findIndex((row) => row.type === "message" && inputs.has(row.messageID))
    next.splice(
      position === -1 ? next.length : position,
      0,
      ...pending
        .filter((item) => item.type === "compaction")
        .map((item): SessionRow => ({ type: "compaction-queued", inboxID: item.id })),
    )
    rows = next
  }

  createEffect(() => partitionPending(rows, pendingPermissions()))
  createEffect(
    on([sessionID, () => client.connection.status()], ([id, status]) => {
      if (status !== "connected") return
      rebuild()
      void data.session.message.sync(id).then(rebuild, () => undefined)
    }),
  )
  createEffect(on(createMemo(revertBoundary), rebuild, { defer: true }))
  const queuedKeys = createMemo(() =>
    data.session.pending
      .list(sessionID())
      .flatMap((item) => {
        if (item.type === "compaction") return [`${item.id}:compaction`]
        if (item.type === "user" && item.delivery === "queue") return [`${item.id}:queue`]
        return []
      })
      .join("\n"),
  )
  createEffect(on(queuedKeys, rebuild, { defer: true }))
  const messageKeys = createMemo(() =>
    data.session.message
      .list(sessionID())
      .flatMap((message) =>
        message.type === "user" || message.type === "synthetic"
          ? [`${message.id}:${message.time.created}:${data.session.input.has(sessionID(), message.id)}`]
          : message.type === "compaction" || message.type === "idle"
            ? [`${message.id}:${message.time.created}`]
            : [],
      )
      .join("\n"),
  )
  const [pages, setPages] = createSignal(0)
  onCleanup(
    data.session.message.onChange((change) => {
      if (change.sessionID === sessionID() && change.type === "prepended") setPages((count) => count + 1)
    }),
  )
  createEffect(on([messageKeys, pages], rebuild, { defer: true }))
  createEffect(on([turnTokens, verbosity, activityItem], rebuild, { defer: true }))

  const isPending = (messageID: string) => {
    const message = data.session.message.get(sessionID(), messageID)
    if (message?.type === "user" || message?.type === "synthetic") return data.session.input.has(sessionID(), messageID)
    return message?.type === "compaction" && message.status === "running"
  }
  const queuedStart = () => {
    const index = rows.findIndex(
      (row) => row.type === "compaction-queued" || (row.type === "message" && isPending(row.messageID)),
    )
    return index === -1 ? rows.length : index
  }
  const appendMessage = (messageID: string) => {
    if (hasMessage(rows, messageID)) return
    const pending = isPending(messageID)
    const compaction = data.session.message.get(sessionID(), messageID)?.type === "compaction"
    const index = pending && !compaction ? rows.length : queuedStart()
    if (!pending) completePrevious(rows, index)
    rows.splice(index, 0, { type: "message", messageID })
  }
  const appendNotice = (messageID: string) =>
    verbosity() === "low" && activityItem() ? rebuild() : appendMessage(messageID)
  const startsStretchRow = (ref: PartRef, part: AppendPart) => {
    if (verbosity() !== "low" || !activityItem() || hasPart(rows, ref)) return false
    if (partPath(part, "low")[0] !== "activity") return false
    const previous = rows[queuedStart() - 1]
    return !(previous?.type === "group" && previous.kind === "activity")
  }
  const appendPart = (messageID: string, partID: string, part: AppendPart) => {
    const ref = { messageID, partID }
    if (startsStretchRow(ref, part)) queueMicrotask(rebuild)
    if (!hasPart(rows, ref)) return append(rows, ref, part, queuedStart(), verbosity())
    if (part.type !== "reasoning" || part.time?.completed === undefined) return
    const row = rows.find(
      (row) =>
        row.type === "group" &&
        row.kind === "reasoning" &&
        groupRefs(row).some((item) => item.messageID === messageID && item.partID === partID),
    )
    if (row?.type === "group") row.completed = true
  }
  const appendFooter = (messageID: string) => {
    if (rows.some((row) => row.type === "assistant-footer" && row.messageID === messageID)) return
    const index = queuedStart()
    completePrevious(rows, index)
    rows.splice(index, 0, { type: "assistant-footer", messageID })
  }

  const subscriptions = [
    data.on("session.inbox.enqueued", (event) => {
      const item = event.data.item
      if (item.type === "user") appendMessage(event.data.inboxID)
      if (item.type === "synthetic" && item.payload.description?.trim()) appendNotice(event.data.inboxID)
    }),
    data.on("session.compaction.started", (event) =>
      appendMessage(event.data.inputID ?? event.id.replace(/^evt_/, "msg_")),
    ),
    data.on("session.synthetic", (event) => {
      if (event.data.description?.trim()) appendNotice(event.id.replace(/^evt_/, "msg_"))
    }),
    data.on("session.agent.selected", (event) => appendMessage(event.id.replace(/^evt_/, "msg_"))),
    data.on("session.text.delta", (event) => {
      if (event.data.delta.trim())
        appendPart(event.data.assistantMessageID, `text:${event.data.ordinal}`, { type: "text" })
    }),
    data.on("session.reasoning.delta", (event) => {
      if (event.data.delta.trim())
        appendPart(event.data.assistantMessageID, `reasoning:${event.data.ordinal}`, { type: "reasoning" })
    }),
    data.on("session.reasoning.ended", (event) => {
      if (event.data.text.trim())
        appendPart(
          event.data.assistantMessageID,
          `reasoning:${event.data.ordinal}`,
          event.data.partial ? { type: "reasoning" } : { type: "reasoning", time: { completed: event.created } },
        )
    }),
    data.on("session.tool.input.started", (event) =>
      appendPart(event.data.assistantMessageID, event.data.id, { type: "tool", name: event.data.name }),
    ),
    data.on("session.step.started", (event) => {
      const index = rows.findIndex(
        (row) => row.type === "assistant-footer" && row.messageID === event.data.assistantMessageID,
      )
      if (index !== -1) rows.splice(index, 1)
    }),
    data.on("session.step.ended", (event) => {
      if (["tool-calls", "unknown"].includes(event.data.finish)) return
      appendFooter(event.data.assistantMessageID)
      if (turnTokens()) rebuild()
    }),
  ]
  onCleanup(() => subscriptions.forEach((unsubscribe) => unsubscribe()))

  return () => rows
}
