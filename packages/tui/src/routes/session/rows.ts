import type { SessionInboxEnqueued, SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { batch, createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js"
import { $RAW, createStore, produce, reconcile, unwrap } from "solid-js/store"
import { useConfig } from "../../config"
import { useData } from "../../context/data"
import { useClient } from "../../context/client"
import {
  append,
  completePrevious,
  groupRefs,
  hasMessage,
  partitionPending,
  partPath,
  type ActivityItem,
  type AppendPart,
  type CacheUsage,
  type PartRef,
  type SessionRow,
  defaultVerbosity,
} from "./grouping/session"
import { groupID } from "./anchors"
import { createRowIndex } from "./row-index"
import { createRowProjection } from "./grouping/reduce"
import { createSegments } from "../../util/segments"
export { reduceSessionRows } from "./grouping/reduce"
export type { CacheUsage, PartRef, SessionRow } from "./grouping/session"

/** The synthetic marker separating a /btw side thread's copied context from its own messages. */
export function isSideThreadNotice(message: SessionMessageInfo) {
  return message.type === "synthetic" && message.metadata?.notice === "side-thread"
}

export function sideThreadNoticeIndex(messages: readonly SessionMessageInfo[]) {
  return messages.findIndex(isSideThreadNotice)
}

/**
 * A page boundary can cut a group in half, which would show a partial summary and
 * give the group a provisional ID (derived from its first part). While the oldest
 * row is a group, keep loading older pages until something precedes it.
 */
export async function completeGroupBoundary(input: {
  rows: readonly SessionRow[]
  messages: () => number
  more: () => boolean
  loadMore: () => Promise<void>
  active: () => boolean
}) {
  while (input.active() && input.rows[0]?.type === "group" && input.more()) {
    const before = input.messages()
    await input.loadMore()
    // A page that adds nothing would otherwise loop forever.
    if (input.messages() === before) return
  }
}

export function createSessionRows(
  sessionID: Accessor<string>,
  onSynced?: (sessionID: string) => void,
  beforePublish?: () => void,
  activityItem: () => ActivityItem | undefined = () => undefined,
  onRebuilt?: (delta: number) => void,
) {
  const data = useData()
  const client = useClient()
  const config = useConfig()
  const [rows, setRows] = createStore<(SessionRow & { key?: string })[]>([])
  const revertBoundary = () => data.session.get(sessionID())?.revert?.messageID
  const turnTokens = () => Boolean(config.data.debug?.turn_tokens)
  const verbosity = () => config.data.session?.verbosity ?? defaultVerbosity

  // An older page changes the list's start only, so what is kept for each message is derived a run at a time.
  const messages = () => data.session.message.list(sessionID())
  const running = createSegments(messages, (items) =>
    items.flatMap((message) => (message.type === "compaction" && message.status === "running" ? [message.id] : [])),
  )
  const runningCompactions = createMemo(() => running().flat(), [], { equals: sameKeys })
  const notices = createSegments(messages, (items) => items.find(isSideThreadNotice)?.id)
  const idles = createSegments(messages, (items) => items.some((message) => message.type === "idle"))
  const rowIndex = createRowIndex(() =>
    [...data.session.pending.list(sessionID()).map((item) => item.id), ...runningCompactions()].filter(isPending),
  )
  const projection = createRowProjection(replaceRows, () => rows.length)
  const [pages, setPages] = createSignal(0)
  onCleanup(
    data.session.message.onChange((change) => {
      if (change.sessionID !== sessionID()) return
      if (change.type === "edited") projection.edit(change.messageID)
      if (change.type === "read") projection.reset()
      if (change.type === "prepended") setPages((count) => count + 1)
    }),
  )
  let whole = true

  function reduce() {
    const all = unwrap(messages())
    const noticeID = notices().find((id) => id !== undefined)
    // A /btw side thread copies its parent's history for the model; only its own messages belong on screen.
    const own = noticeID === undefined ? all : all.slice(all.findIndex((message) => message.id === noticeID) + 1)
    const pending = data.session.pending.list(sessionID())
    const queued = new Set(
      pending.flatMap((item) => (item.type === "user" && item.delivery === "queue" ? [item.id] : [])),
    )
    const revert = revertBoundary()
    // IDs don't follow the transcript: a queued or steered prompt keeps the ID it was admitted with and moves to the end
    // on delivery, so hide from the boundary's place. Only a boundary that isn't loaded falls back to IDs.
    const cut = revert && !queued.has(revert) ? own.findIndex((message) => message.id === revert) : -1
    const visible = !revert ? own : cut === -1 ? own.filter((message) => message.id < revert) : own.slice(0, cut)
    // The parts hold for the whole transcript, not for a cut of it.
    if (!whole || visible !== all) projection.reset()
    whole = visible === all
    projection.update({
      messages: visible,
      rules: {
        turnTokens: turnTokens(),
        verbosity: verbosity(),
        activityItem: activityItem(),
        legacy: turnTokens() && !(whole ? idles().some(Boolean) : visible.some((message) => message.type === "idle")),
      },
      held: new Map([
        ...data.session.input.list(sessionID()).map((id) => [id, "input"] as const),
        ...[...queued].map((id) => [id, "queued"] as const),
        ...runningCompactions().map((id) => [id, "compaction"] as const),
      ]),
      blocked: pendingPermissions(),
      queuedCompactions: pending.flatMap((item) => (item.type === "compaction" ? [item.id] : [])),
    })
  }

  // Rows have no `id`, Solid's default reconcile key. Matching by position instead would move every
  // row into another store object whenever older history is prepended, remounting the whole transcript.
  // Rows inserted live carry no key, so the current rows of the range are matched by their computed keys.
  // Rows that are the same at the range's ends are left alone: most rebuilds only add rows or change none.
  function replaceRows(start: number, remove: number, next: SessionRow[]) {
    const current = unwrap(rows)
    const shorter = Math.min(remove, next.length)
    let same = 0
    while (same < shorter && sameRow(current[start + same]!, next[same]!)) same++
    let ending = 0
    while (ending < shorter - same && sameRow(current[start + remove - 1 - ending]!, next[next.length - 1 - ending]!))
      ending++
    const from = start + same
    const gone = remove - same - ending
    const added = next.slice(same, next.length - ending)
    if (gone > 0 || added.length > 0) {
      rowIndex.remove(current.slice(from, from + gone))
      const places = new Map(current.slice(from, from + gone).map((row, index) => [rowKey(row), from + index]))
      const placed = added.map((row) => {
        const key = rowKey(row)
        const at = places.get(key)
        if (at === undefined) return keyed(row)
        places.delete(key)
        setRows(at, "key", key)
        setRows(at, reconcile(keyed(row), { key: "key" }))
        return current[at]!
      })
      if (gone !== placed.length || placed.some((row, index) => current[from + index] !== row))
        setRows(settled([...current.slice(0, from), ...placed, ...current.slice(from + gone)]))
      rowIndex.add(current.slice(from, from + placed.length))
    }
    return current.slice(start, start + next.length)
  }

  function rebuild() {
    const before = rows.length
    batch(() => {
      reduce()
      onRebuilt?.(rows.length - before)
    })
  }

  function pendingPermissions() {
    return new Set(
      (data.session.permission.list(sessionID()) ?? []).flatMap((request) =>
        request.source?.type === "tool" ? [request.source.id] : [],
      ),
    )
  }

  let blocked: { messageID: string; id: string }[] = []
  createEffect(() => {
    const pending = pendingPermissions()
    // A blocked tool stands at its group's end, and goes back to its place when its part is worked out again.
    const sources = (data.session.permission.list(sessionID()) ?? []).flatMap((request) =>
      request.source?.type === "tool" ? [{ messageID: request.source.messageID, id: request.source.id }] : [],
    )
    ;[...blocked, ...sources].forEach((source) => projection.edit(source.messageID))
    blocked = sources
    setRows(
      produce((draft) => {
        partitionPending(draft, pending)
      }),
    )
  })

  createEffect(
    on([sessionID, () => client.connection.status()], ([id, status]) => {
      if (status !== "connected") return
      rebuild()
      void data.session.pending.sync(id).catch(() => undefined)
      void data.session.message
        .sync(id)
        .then(async () => {
          if (sessionID() !== id) return
          rebuild()
          // Restoration waits for complete boundary groups so saved group IDs resolve.
          await completeGroupBoundary({
            rows,
            messages: () => data.session.message.list(id).length,
            more: () => sideThreadNoticeIndex(data.session.message.list(id)) === -1 && data.session.message.more(id),
            loadMore: () => data.session.message.loadMore(id, { beforePublish }),
            active: () => sessionID() === id,
          }).catch(() => undefined)
          if (sessionID() === id) onSynced?.(id)
        })
        .catch(() => undefined)
    }),
  )

  // Re-reduce when the revert boundary changes (stage/clear/commit). These reactions defer
  // their first run: the mount effect above has already reduced the same state.
  // Each trigger is a memo that notifies only when its value changes: the store calls that feed
  // them run again on every write to the session's info, pending list or message list (a token,
  // a subagent's status), and a full re-reduce costs the whole transcript each time.
  createEffect(on(createMemo(revertBoundary), rebuild, { defer: true }))

  const queuedKeys = createMemo(
    () =>
      data.session.pending.list(sessionID()).flatMap((item) => {
        if (item.type === "compaction") return [`${item.id}:compaction`]
        if (item.type === "user" && item.delivery === "queue") return [`${item.id}:queue`]
        return []
      }),
    [],
    { equals: sameKeys },
  )
  createEffect(on(queuedKeys, rebuild, { defer: true }))

  const keys = createSegments(messages, (items) =>
    items.flatMap((message) =>
      message.type === "user" || message.type === "synthetic"
        ? [`${message.id}:${message.time.created}:${data.session.input.has(sessionID(), message.id)}`]
        : message.type === "compaction" || message.type === "idle"
          ? [`${message.id}:${message.time.created}`]
          : [],
    ),
  )
  const messageKeys = createMemo(() => keys().flat(), [], { equals: sameKeys })
  // A page that holds only a turn's steps changes no key, and its rows still belong on screen.
  createEffect(on([messageKeys, pages], rebuild, { defer: true }))

  createEffect(on([turnTokens, verbosity, activityItem], rebuild, { defer: true }))

  // At low with a plugin's notice rule a program notice may join the stretch's line (`joinStretches`), the one that
  // came while a step runs included: a full reduce places it, so it never draws a row of its own for a frame first.
  const appendNotice = (messageID: string) =>
    verbosity() === "low" && activityItem() ? rebuild() : appendMessage(messageID)
  const appendMessage = (messageID: string) =>
    setRows(
      produce((draft) => {
        if (hasMessage(draft, messageID)) return
        const pending = isPending(messageID)
        const message = data.session.message.get(sessionID(), messageID)
        const index =
          message?.type === "compaction" && pending ? queuedStart(draft) : pending ? draft.length : queuedStart(draft)
        if (!pending) completePrevious(draft, index)
        draft.splice(index, 0, { type: "message", messageID })
        rowIndex.addMessage(messageID)
      }),
    )

  // A part that starts a row of work where a stretch's row is already drawn above (past its notices or a step's
  // footer, reduceSessionRows `joinStretches`) draws at once, then joins that row once the store holds it, as a full
  // reduce places it.
  const startsStretchRow = (ref: PartRef, part: AppendPart) => {
    if (verbosity() !== "low" || !activityItem() || rowIndex.hasPart(ref)) return false
    if (partPath(part, "low")[0] !== "activity") return false
    const previous = rows[queuedStart(rows) - 1]
    return !(previous?.type === "group" && previous.kind === "activity")
  }

  const appendPart = (ref: PartRef, part: AppendPart) => {
    if (startsStretchRow(ref, part)) queueMicrotask(rebuild)
    const placed = rowIndex.hasPart(ref)
    if (placed && (part.type !== "reasoning" || part.time?.completed === undefined)) return
    // An activity row holds its thoughts in a subgroup, which has no end of its own to mark.
    if (placed && partPath(part, verbosity())[0] !== "reasoning") return
    setRows(
      produce((draft) => {
        if (!placed) {
          append(draft, ref, part, queuedStart(draft), verbosity())
          rowIndex.addPart(ref)
          return
        }
        const row = draft.findLast(
          (row) =>
            row.type === "group" &&
            row.kind === "reasoning" &&
            groupRefs(row).some((item) => item.messageID === ref.messageID && item.partID === ref.partID),
        )
        if (row?.type === "group" && row.kind === "reasoning") row.completed = true
      }),
    )
  }

  const appendFooter = (messageID: string) =>
    setRows(
      produce((draft) => {
        if (draft.some((row) => row.type === "assistant-footer" && row.messageID === messageID)) return
        const index = queuedStart(draft)
        completePrevious(draft, index)
        draft.splice(index, 0, { type: "assistant-footer", messageID })
      }),
    )

  const removeFooter = (messageID: string) =>
    setRows(
      produce((draft) => {
        const index = draft.findIndex((row) => row.type === "assistant-footer" && row.messageID === messageID)
        if (index !== -1) draft.splice(index, 1)
      }),
    )

  const isPending = (messageID: string) => {
    const message = data.session.message.get(sessionID(), messageID)
    if (message?.type === "user" || message?.type === "synthetic") return data.session.input.has(sessionID(), messageID)
    return message?.type === "compaction" && message.status === "running"
  }

  const queuedStart = (rows: SessionRow[]) => rowIndex.queuedStart(rows)

  const message = (event: { id: string; data: { sessionID: string } }) => {
    if (event.data.sessionID === sessionID()) appendMessage(event.id.replace(/^evt_/, "msg_"))
  }
  const input = (event: SessionInboxEnqueued) => {
    if (
      event.data.sessionID === sessionID() &&
      (event.data.item.type === "user" ||
        (event.data.item.type === "synthetic" &&
          event.data.item.payload.metadata?.notice !== "side-thread" &&
          event.data.item.payload.description?.trim()))
    )
      (event.data.item.type === "synthetic" ? appendNotice : appendMessage)(event.data.inboxID)
  }
  const subscriptions = [
    data.on("session.inbox.enqueued", input),
    data.on("session.compaction.started", (event) => {
      if (event.data.sessionID === sessionID()) appendMessage(event.data.inputID ?? event.id.replace(/^evt_/, "msg_"))
    }),
    data.on("session.instructions.updated", message),
    data.on("session.synthetic", (event) => {
      if (event.data.sessionID === sessionID() && event.data.description?.trim())
        appendNotice(event.id.replace(/^evt_/, "msg_"))
    }),
    data.on("session.shell.started", message),
    data.on("session.agent.selected", message),
    data.on("session.model.selected", message),
    data.on("session.moved", message),
    data.on("session.text.delta", (event) => {
      if (event.data.sessionID === sessionID() && event.data.delta.trim())
        appendPart({ messageID: event.data.assistantMessageID, partID: `text:${event.data.ordinal}` }, { type: "text" })
    }),
    data.on("session.text.ended", (event) => {
      if (event.data.sessionID === sessionID() && event.data.text.trim())
        appendPart({ messageID: event.data.assistantMessageID, partID: `text:${event.data.ordinal}` }, { type: "text" })
    }),
    data.on("session.reasoning.delta", (event) => {
      if (event.data.sessionID === sessionID() && event.data.delta.trim())
        appendPart(
          { messageID: event.data.assistantMessageID, partID: `reasoning:${event.data.ordinal}` },
          { type: "reasoning" },
        )
    }),
    data.on("session.reasoning.ended", (event) => {
      if (event.data.sessionID === sessionID() && event.data.text.trim())
        appendPart(
          { messageID: event.data.assistantMessageID, partID: `reasoning:${event.data.ordinal}` },
          // A partial end (an external runner's thought still being written) records its text so far, not its end.
          event.data.partial ? { type: "reasoning" } : { type: "reasoning", time: { completed: event.created } },
        )
    }),
    data.on("session.tool.input.started", (event) => {
      if (event.data.sessionID === sessionID())
        appendPart(
          { messageID: event.data.assistantMessageID, partID: event.data.id },
          { type: "tool", name: event.data.name },
        )
    }),
    data.on("session.retry.scheduled", (event) => {
      if (event.data.sessionID === sessionID()) appendFooter(event.data.assistantMessageID)
    }),
    data.on("session.step.started", (event) => {
      if (event.data.sessionID === sessionID()) removeFooter(event.data.assistantMessageID)
    }),
    data.on("session.step.ended", (event) => {
      if (event.data.sessionID !== sessionID() || ["tool-calls", "unknown"].includes(event.data.finish)) return
      appendFooter(event.data.assistantMessageID)
      if (turnTokens()) rebuild()
    }),
    data.on("session.step.failed", (event) => {
      if (event.data.sessionID !== sessionID()) return
      appendFooter(event.data.assistantMessageID)
      if (turnTokens()) rebuild()
    }),
  ]
  onCleanup(() => subscriptions.forEach((unsubscribe) => unsubscribe()))

  return rows
}

function sameKeys(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((key, index) => key === b[index])
}

function keyed(row: SessionRow) {
  return { ...row, key: rowKey(row) }
}

/** The same row, by value; the reconcile key a row may carry is not part of it. */
function sameRow(a: SessionRow & { key?: string }, b: SessionRow) {
  return sameValue({ ...a, key: undefined }, { ...b, key: undefined })
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a).filter((key) => (a as Record<string, unknown>)[key] !== undefined)
  const other = Object.keys(b).filter((key) => (b as Record<string, unknown>)[key] !== undefined)
  return (
    keys.length === other.length &&
    keys.every((key) => sameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
  )
}

function rowKey(row: SessionRow) {
  switch (row.type) {
    case "group":
      return groupID(row, 0)
    case "part":
      return JSON.stringify([row.type, row.ref.messageID, row.ref.partID])
    case "message":
    case "assistant-footer":
      return JSON.stringify([row.type, row.messageID])
    case "compaction-queued":
      return JSON.stringify([row.type, row.inboxID])
    case "turn-usage":
      return JSON.stringify([row.type, row.messageIDs[0]])
    default:
      return row satisfies never
  }
}

export function cacheReuseDrop(previous: CacheUsage | undefined, current: CacheUsage) {
  if (previous === undefined) return
  if (
    previous.model.providerID !== current.model.providerID ||
    previous.model.id !== current.model.id ||
    previous.model.variant !== current.model.variant
  )
    return
  const drop = previous.read - current.read
  // OpenAI cache reads can move between one and two 1,024-token buckets without a material loss of reuse.
  if (current.model.providerID === "openai" && drop >= 1_024 && drop <= 2_048) return
  return drop > 0 ? drop : undefined
}

export function messageBoundaryIDs(rows: SessionRow[], messages: SessionMessageInfo[]) {
  const byID = new Map(messages.map((message) => [message.id, message]))
  return firstBoundaries(rows.map((row) => rowBoundaryMessageID(row, (id) => byID.get(id))))
}

/** Each row's message ID where that message's first row is, given the message ID of every row. */
export function firstBoundaries(ids: readonly (string | undefined)[]) {
  const seen = new Set<string>()
  return ids.map((id) => {
    if (!id || seen.has(id)) return undefined
    seen.add(id)
    return id
  })
}

export function sessionRowID(row: SessionRow, boundaryID?: string) {
  if (boundaryID) return boundaryID
  if (row.type === "part") return `session-part:${row.ref.messageID}:${row.ref.partID}`
}

export function rowBoundaryMessageID(row: SessionRow, message: (messageID: string) => SessionMessageInfo | undefined) {
  if (row.type === "message") {
    const found = message(row.messageID)
    if (found?.type === "user" && found.text.trim()) return found.id
    return undefined
  }
  const messageID =
    row.type === "part"
      ? row.ref.messageID
      : row.type === "group"
        ? groupRefs(row)[0]?.messageID
        : row.type === "assistant-footer"
          ? row.messageID
          : row.type === "turn-usage"
            ? row.messageIDs[0]
            : undefined
  if (!messageID) return undefined
  const found = message(messageID)
  if (found?.type === "assistant") return found.id
}

export function resolvePart(message: SessionMessageAssistant, partID: string) {
  const tool = message.content.find((part) => part.type === "tool" && part.id === partID)
  if (tool) return tool
  const match = /^(text|reasoning):(\d+)$/.exec(partID)
  if (!match) return
  const ordinal = Number(match[2])
  return message.content.filter((part) => part.type === match[1])[ordinal]
}

/**
 * Rows that are all plain store values. A store unwraps every value it is given, down to each row's own values, unless
 * the value says it is plain: without that an older page walks the whole transcript's rows.
 */
function settled(rows: SessionRow[]) {
  return Object.defineProperty(rows, $RAW, { value: rows })
}
