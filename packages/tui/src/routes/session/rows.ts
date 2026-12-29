import type { SessionInboxEnqueued, SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { batch, createEffect, createMemo, on, onCleanup, type Accessor } from "solid-js"
import { createStore, produce, reconcile, unwrap } from "solid-js/store"
import { useConfig } from "../../config"
import { useData } from "../../context/data"
import { useClient } from "../../context/client"
import {
  append,
  completePrevious,
  groupRefs,
  hasMessage,
  messagePath,
  partitionPending,
  partPath,
  projectEntries,
  activityNouns,
  type ActivityItem,
  type AppendPart,
  type CacheUsage,
  type PartRef,
  type ProjectionEntry,
  type SessionRow,
  type Verbosity,
  defaultVerbosity,
} from "./grouping/session"
import { groupID } from "./anchors"
import { createRowIndex } from "./row-index"
import { stretches, type StretchRole } from "./grouping/stretch"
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

  const runningCompactions = createMemo(
    () =>
      data.session.message
        .list(sessionID())
        .flatMap((message) => (message.type === "compaction" && message.status === "running" ? [message.id] : [])),
    [],
    { equals: sameKeys },
  )
  const rowIndex = createRowIndex(() =>
    [...data.session.pending.list(sessionID()).map((item) => item.id), ...runningCompactions()].filter(isPending),
  )

  function reduce() {
    const all = data.session.message.list(sessionID())
    const notice = sideThreadNoticeIndex(all)
    // A /btw side thread copies its parent's history for the model; only its own messages belong on screen.
    const messages = notice === -1 ? all : all.slice(notice + 1)
    const inputs = new Set(data.session.input.list(sessionID()))
    const pending = data.session.pending.list(sessionID())
    const queued = new Set(
      pending.flatMap((item) => (item.type === "user" && item.delivery === "queue" ? [item.id] : [])),
    )
    const visible = queued.size === 0 ? messages : messages.filter((message) => !queued.has(message.id))
    const boundary = revertBoundary()
    // IDs don't follow the transcript: a queued or steered prompt keeps the ID it was admitted with and moves to the end
    // on delivery, so hide from the boundary's place. Only a boundary that isn't loaded falls back to IDs.
    const cut = boundary ? visible.findIndex((message) => message.id === boundary) : -1
    const rows = reduceSessionRows(
      !boundary ? visible : cut === -1 ? visible.filter((message) => message.id < boundary) : visible.slice(0, cut),
      inputs,
      turnTokens(),
      verbosity(),
      activityItem(),
    )
    partitionPending(rows, pendingPermissions())
    const position = rows.findIndex((row) => row.type === "message" && inputs.has(row.messageID))
    rows.splice(
      position === -1 ? rows.length : position,
      0,
      ...pending
        .filter((item) => item.type === "compaction")
        .map((item): SessionRow => ({ type: "compaction-queued", inboxID: item.id })),
    )
    return rows
  }

  // Rows have no `id`, Solid's default reconcile key. Matching by position instead would move every
  // row into another store object whenever older history is prepended, remounting the whole transcript.
  // Rows inserted live carry no key, so key the current rows too before matching.
  // Most rebuilds follow a message that only adds rows at the end (a finished subagent's report, an
  // idle marker) or changes none; those skip the keyed reconcile, the bulk of a rebuild's cost.
  function rebuild() {
    const before = rows.length
    batch(() => {
      const next = reduce()
      rowIndex.reset(next)
      const current = unwrap(rows)
      let same = 0
      while (same < current.length && same < next.length && sameRow(current[same]!, next[same]!)) same++
      if (same === current.length) {
        if (same < next.length) setRows(produce((draft) => draft.push(...next.slice(same).map(keyed))))
      } else {
        setRows(
          produce((draft) => {
            draft.forEach((row) => {
              row.key = rowKey(row)
            })
          }),
        )
        setRows(reconcile(next.map(keyed), { key: "key" }))
      }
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

  createEffect(() => {
    const pending = pendingPermissions()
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

  const messageKeys = createMemo(
    () =>
      data.session.message
        .list(sessionID())
        .flatMap((message) =>
          message.type === "user" || message.type === "synthetic"
            ? [`${message.id}:${message.time.created}:${data.session.input.has(sessionID(), message.id)}`]
            : message.type === "compaction" || message.type === "idle"
              ? [`${message.id}:${message.time.created}`]
              : [],
        ),
    [],
    { equals: sameKeys },
  )
  createEffect(on(messageKeys, rebuild, { defer: true }))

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

export function reduceSessionRows(
  messages: SessionMessageInfo[],
  inputs = new Set<string>(),
  turnTokens = false,
  verbosity: Verbosity = defaultVerbosity,
  activityItem?: ActivityItem,
) {
  const isInput = (message: SessionMessageInfo) => inputs.has(message.id)
  const pendingCompactions = messages.filter((message) => message.type === "compaction" && message.status === "running")
  const pending = new Set([...pendingCompactions.map((message) => message.id), ...inputs])
  const usage = turnTokens
    ? { steps: [] as SessionMessageAssistant[], previousTurnCache: undefined as CacheUsage | undefined }
    : undefined
  // Without any idle marker, history predates markers and a turn ends with its terminal step.
  // With markers, steers keep the turn open, so usage accumulates until the marker closes it.
  const legacy = !messages.some((message) => message.type === "idle")
  const flushTurn = (rows: ProjectionEntry[]) => {
    if (!usage) return
    const steps = usage.steps.filter(hasTokenUsage)
    const last = steps.at(-1)
    usage.steps.length = 0
    if (!last) return
    rows.push({
      entry: {
        type: "turn-usage",
        messageIDs: steps.map((step) => step.id),
        ...(usage.previousTurnCache === undefined ? {} : { previousCache: usage.previousTurnCache }),
      },
    })
    usage.previousTurnCache = { read: last.tokens.cache.read, model: last.model }
  }
  // An execution failure that repeats the error of the turn's last step or compaction is already on screen.
  let shownError: SessionMessageAssistant["error"]
  const entries = [
    ...messages.filter((message) => !pending.has(message.id)),
    ...pendingCompactions,
    ...messages.filter(isInput),
  ].reduce<ProjectionEntry[]>((rows, message) => {
    if (message.type !== "assistant") {
      if (message.type === "idle") {
        if (message.error && (message.error.type !== shownError?.type || message.error.message !== shownError.message))
          rows.push({ entry: { type: "message", messageID: message.id }, path: [], closesPrevious: true })
        shownError = undefined
        flushTurn(rows)
        return rows
      }
      if (message.type === "synthetic" && !message.description?.trim()) return rows
      if (message.type === "compaction" && message.status !== "running")
        shownError = message.status === "failed" ? message.error : undefined
      if (message.type === "compaction" && message.status === "completed" && usage) usage.previousTurnCache = undefined
      rows.push({
        entry: { type: "message", messageID: message.id },
        path: messagePath(message, verbosity),
        closesPrevious: !pending.has(message.id),
      })
      return rows
    }
    usage?.steps.push(message)
    shownError = message.error
    const ordinals = { text: 0, reasoning: 0 }
    message.content.forEach((part) => {
      const partID = part.type === "tool" ? part.id : `${part.type}:${ordinals[part.type]++}`
      if ((part.type === "text" || part.type === "reasoning") && !part.text.trim()) return
      rows.push({
        entry: { type: "part", ref: { messageID: message.id, partID } },
        part,
        path: partPath(part, verbosity),
      })
    })
    const terminal = (message.finish && !["tool-calls", "unknown"].includes(message.finish)) || message.error
    if (terminal || message.retry) {
      rows.push({ entry: { type: "assistant-footer", messageID: message.id } })
    }
    if (terminal && legacy) flushTurn(rows)
    return rows
  }, [])
  if (verbosity !== "low" || !activityItem) return projectEntries(entries)
  return projectEntries(joinStretches(entries, messages, activityItem))
}

/**
 * Low verbosity with a plugin's notice rule (the layout's `transcript.activityItem`): each stretch of work between
 * two drawn rows that are not work is one activity row. A stretch holds the activity rows (calls, thoughts,
 * instruction loads), the notices the rule names (taken or still in the inbox), and the rows that draw no content of their own: the footer of a
 * step that ended well and a turn's usage. With a call or thought in it, its notices join the row wherever they
 * stand, its usage rows draw after the row, and of its footers only the last does, after them, unless work came after
 * it (a turn still runs: its own footer will say when it ended). Anything else
 * ends a stretch: a prompt, answer text, a question, a delegation, a step that failed, was interrupted or retries.
 */
function joinStretches(
  entries: ProjectionEntry[],
  messages: SessionMessageInfo[],
  activityItem: ActivityItem,
): ProjectionEntry[] {
  const byID = new Map(messages.map((message) => [message.id, message]))
  const work = (item: ProjectionEntry) => item.path?.[0] === "activity"
  // A notice still in the inbox (it came while a step runs; the next step takes it) joins too: it counts in the line
  // from the moment it comes, not from the moment the model reads it.
  const notice = (item: ProjectionEntry) => {
    if (item.entry.type !== "message") return false
    const message = byID.get(item.entry.messageID)
    return message !== undefined && activityNouns(activityItem, message).length > 0
  }
  const footer = (item: ProjectionEntry) => {
    if (item.entry.type !== "assistant-footer") return false
    const message = byID.get(item.entry.messageID)
    return message?.type === "assistant" && !message.error && !message.retry
  }
  const quiet = (item: ProjectionEntry) => footer(item) || item.entry.type === "turn-usage"
  const role = (item: ProjectionEntry): StretchRole =>
    work(item) ? "work" : notice(item) ? "notice" : quiet(item) ? "quiet" : "end"
  return stretches(entries, role).flatMap((segment): ProjectionEntry[] => {
    if (segment.type === "end") return [segment.item]
    const stretch = segment.items
    if (!segment.work) return [...stretch]
    // The last footer says when the stretch's last turn ended; work after it means a turn still runs: none then.
    const end = stretch.findLastIndex(footer)
    const last = stretch.slice(end + 1).some(work) ? undefined : stretch[end]
    return [
      ...stretch.flatMap((item): ProjectionEntry[] =>
        work(item) ? [item] : notice(item) ? [{ ...item, path: ["activity"] }] : [],
      ),
      ...stretch.filter((item) => item.entry.type === "turn-usage" || item === last),
    ]
  })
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

function hasTokenUsage(
  message: SessionMessageAssistant,
): message is SessionMessageAssistant & { tokens: NonNullable<SessionMessageAssistant["tokens"]> } {
  return message.tokens !== undefined && tokenTotal(message.tokens) > 0
}

function tokenTotal(tokens: NonNullable<SessionMessageAssistant["tokens"]>) {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
}

export function messageBoundaryIDs(rows: SessionRow[], messages: SessionMessageInfo[]) {
  const byID = new Map(messages.map((message) => [message.id, message]))
  const seen = new Set<string>()
  return rows.map((row) => {
    const id = rowBoundaryMessageID(row, byID)
    if (!id || seen.has(id)) return undefined
    seen.add(id)
    return id
  })
}

export function sessionRowID(row: SessionRow, boundaryID?: string) {
  if (boundaryID) return boundaryID
  if (row.type === "part") return `session-part:${row.ref.messageID}:${row.ref.partID}`
}

function rowBoundaryMessageID(row: SessionRow, messages: Map<string, SessionMessageInfo>) {
  if (row.type === "message") {
    const message = messages.get(row.messageID)
    if (message?.type === "user" && message.text.trim()) return message.id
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
  const message = messages.get(messageID)
  if (message?.type === "assistant") return message.id
}

export function resolvePart(message: SessionMessageAssistant, partID: string) {
  const tool = message.content.find((part) => part.type === "tool" && part.id === partID)
  if (tool) return tool
  const match = /^(text|reasoning):(\d+)$/.exec(partID)
  if (!match) return
  const ordinal = Number(match[2])
  return message.content.filter((part) => part.type === match[1])[ordinal]
}
