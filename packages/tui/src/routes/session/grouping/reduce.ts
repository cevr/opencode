import type { SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import {
  activityNouns,
  defaultVerbosity,
  messagePath,
  partitionPending,
  partPath,
  projectEntries,
  type ActivityItem,
  type CacheUsage,
  type ProjectionEntry,
  type SessionRow,
  type Verbosity,
} from "./session"
import { stretches, type StretchRole } from "./stretch"

export type RowRules = {
  readonly turnTokens: boolean
  readonly verbosity: Verbosity
  readonly activityItem?: ActivityItem
  /** No message is an idle marker: history predates markers and a turn ends with its terminal step. */
  readonly legacy: boolean
}

/** What the messages before a place leave for the ones after it. */
type Carry = {
  // An execution failure that repeats the error of the turn's last step or compaction is already on screen.
  shownError?: SessionMessageAssistant["error"]
  // With idle markers, steers keep the turn open, so usage accumulates until the marker closes it.
  steps: SessionMessageAssistant[]
  previousTurnCache?: CacheUsage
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
  const rules = { turnTokens, verbosity, activityItem, legacy: !messages.some((message) => message.type === "idle") }
  const carry: Carry = { steps: [] }
  const entries = [
    ...messages.filter((message) => !pending.has(message.id)),
    ...pendingCompactions,
    ...messages.filter(isInput),
  ].flatMap((message) => messageEntries(message, carry, rules, pending.has(message.id)))
  return project(entries, messages, rules)
}

/** The entries of one message, after those before it left `carry`, which it updates. */
function messageEntries(message: SessionMessageInfo, carry: Carry, rules: RowRules, pending: boolean) {
  const rows: ProjectionEntry[] = []
  const flushTurn = () => {
    if (!rules.turnTokens) return
    const steps = carry.steps.filter(hasTokenUsage)
    const last = steps.at(-1)
    carry.steps = []
    if (!last) return
    rows.push({
      entry: {
        type: "turn-usage",
        messageIDs: steps.map((step) => step.id),
        ...(carry.previousTurnCache === undefined ? {} : { previousCache: carry.previousTurnCache }),
      },
    })
    carry.previousTurnCache = { read: last.tokens.cache.read, model: last.model }
  }
  if (message.type !== "assistant") {
    if (message.type === "idle") {
      const error = carry.shownError
      if (message.error && (message.error.type !== error?.type || message.error.message !== error.message))
        rows.push({ entry: { type: "message", messageID: message.id }, path: [], closesPrevious: true })
      carry.shownError = undefined
      flushTurn()
      return rows
    }
    if (message.type === "synthetic" && !message.description?.trim()) return rows
    if (message.type === "compaction" && message.status !== "running")
      carry.shownError = message.status === "failed" ? message.error : undefined
    if (message.type === "compaction" && message.status === "completed") carry.previousTurnCache = undefined
    rows.push({
      entry: { type: "message", messageID: message.id },
      path: messagePath(message, rules.verbosity),
      closesPrevious: !pending,
    })
    return rows
  }
  if (rules.turnTokens) carry.steps.push(message)
  carry.shownError = message.error
  const ordinals = { text: 0, reasoning: 0 }
  message.content.forEach((part) => {
    const partID = part.type === "tool" ? part.id : `${part.type}:${ordinals[part.type]++}`
    if ((part.type === "text" || part.type === "reasoning") && !part.text.trim()) return
    rows.push({
      entry: { type: "part", ref: { messageID: message.id, partID } },
      part,
      path: partPath(part, rules.verbosity),
    })
  })
  const terminal = (message.finish && !["tool-calls", "unknown"].includes(message.finish)) || message.error
  if (terminal || message.retry) {
    rows.push({ entry: { type: "assistant-footer", messageID: message.id } })
  }
  if (terminal && rules.legacy) flushTurn()
  return rows
}

/** `closed`: a row that closes the one before it follows these entries. */
function project(
  entries: ProjectionEntry[],
  messages: readonly SessionMessageInfo[],
  rules: RowRules,
  closed = false,
): SessionRow[] {
  if (rules.verbosity !== "low" || !rules.activityItem) return projectEntries(entries, closed)
  return projectEntries(joinStretches(entries, messages, rules.activityItem), closed)
}

// The messages a part of the transcript holds before it may end.
const PART_SIZE = 32

/**
 * A run of the transcript whose rows depend on its own messages and `before` alone: the message after it starts with a
 * row that ends any group or stretch, so nothing joins across.
 */
type Part = {
  readonly first: SessionMessageInfo
  /** How many of the list's messages it covers, the held ones among them. */
  readonly span: number
  /** Its messages that draw at the transcript's end, not here. */
  readonly held: readonly SessionMessageInfo[]
  readonly before: Carry
  readonly after: Carry
  rows: readonly SessionRow[]
}

export type ProjectionInput = {
  messages: readonly SessionMessageInfo[]
  rules: RowRules
  /** Messages that wait or still run, which draw at the end in this order of kinds; a queued prompt draws nowhere. */
  held: ReadonlyMap<string, "compaction" | "input" | "queued">
  /** The tools that wait for a permission. */
  blocked: Set<string>
  /** Compactions in the inbox. */
  queuedCompactions: readonly string[]
}

/**
 * Keeps a session's rows as `reduceSessionRows` places them, working out only the parts of the transcript that
 * changed: an older page costs its own messages and the part it joins. `replace` puts `rows` in the place of `remove`
 * rows from `start` and returns the rows then there.
 */
export function createRowProjection(
  replace: (start: number, remove: number, rows: SessionRow[]) => readonly SessionRow[],
  length: () => number,
) {
  let parts: Part[] = []
  let last: ProjectionInput | undefined
  const partOf = new Map<string, Part>()
  const edited = new Set<string>()

  const build = (messages: readonly SessionMessageInfo[], start: Carry, input: ProjectionInput) => {
    const made: Part[] = []
    const carry = { ...start, steps: [...start.steps] }
    let before = start
    let covered: SessionMessageInfo[] = []
    let held: SessionMessageInfo[] = []
    let entries: ProjectionEntry[] = []
    const end = (after: Carry, closed: boolean) => {
      const first = covered[0]
      if (!first) return
      const rows = closed ? project(entries, covered, input.rules, true) : []
      if (closed) partitionPending(rows, input.blocked)
      const part: Part = { first, span: covered.length, held, before, after, rows }
      covered.forEach((message) => partOf.set(message.id, part))
      made.push(part)
    }
    for (const message of messages) {
      const kind = input.held.get(message.id)
      if (kind) {
        covered.push(message)
        if (kind !== "queued") held.push(message)
        continue
      }
      const passed = covered.length >= PART_SIZE ? { ...carry, steps: [...carry.steps] } : undefined
      const own = messageEntries(message, carry, input.rules, false)
      if (passed && standsAlone(own[0], message, input.rules)) {
        end(passed, true)
        before = passed
        covered = []
        held = []
        entries = []
      }
      covered.push(message)
      own.forEach((entry) => entries.push(entry))
    }
    return {
      made,
      after: carry,
      /** Ends the last part before a part that is kept. */
      close: () => end(carry, true),
      /** Ends the transcript: what waits or runs draws after everything else. */
      finish(others: readonly Part[]) {
        end(carry, false)
        const waiting = [...others, ...made].flatMap((part) => part.held)
        const ordered = (["compaction", "input"] as const).flatMap((kind) =>
          waiting.filter((message) => input.held.get(message.id) === kind),
        )
        const rest = { ...carry, steps: [...carry.steps] }
        const rows = project(
          [...entries, ...ordered.flatMap((message) => messageEntries(message, rest, input.rules, true))],
          [...covered, ...ordered],
          input.rules,
        )
        partitionPending(rows, input.blocked)
        const queue = rows.findIndex((row) => row.type === "message" && input.held.get(row.messageID) === "input")
        rows.splice(
          queue === -1 ? rows.length : queue,
          0,
          ...input.queuedCompactions.map((inboxID): SessionRow => ({ type: "compaction-queued", inboxID })),
        )
        const part = made.at(-1)
        if (part) part.rows = rows
        return rows
      },
    }
  }

  const place = (start: number, remove: number, made: readonly Part[], loose: SessionRow[] = []) => {
    const rows = made.length ? made.flatMap((part) => part.rows) : loose
    const placed = replace(start, remove, rows)
    let at = 0
    made.forEach((part) => (part.rows = placed.slice(at, (at += part.rows.length))))
  }

  const update = (input: ProjectionInput) => {
    const messages = input.messages
    const older = parts[0] && last && sameRules(last.rules, input.rules) ? messages.indexOf(parts[0].first) : -1
    last?.held.forEach((kind, id) => input.held.get(id) !== kind && edited.add(id))
    input.held.forEach((kind, id) => last?.held.get(id) !== kind && edited.add(id))
    // The last part follows what is live, so it is always worked out again, as is all that comes after an edit.
    const intact =
      older === -1
        ? 0
        : [...edited].reduce((least, id) => {
            const index = parts.indexOf(partOf.get(id)!)
            partOf.delete(id)
            return index === -1 ? least : Math.min(least, index)
          }, parts.length - 1)
    edited.clear()
    last = input
    const covers = (list: readonly Part[]) => list.reduce((total, part) => total + part.span, 0)
    // A part ends because of the message after it: once that one is gone or changed what it draws, the part does not hold.
    const holds = (count: number) => {
      const next = messages[older + covers(parts.slice(0, count))]
      if (!next || input.held.has(next.id)) return false
      return standsAlone(messageEntries(next, { steps: [] }, input.rules, false)[0], next, input.rules)
    }
    let kept = intact
    while (kept > 0 && !holds(kept)) kept--
    if (kept <= 0) {
      partOf.clear()
      const all = build(messages, { steps: [] }, input)
      const loose = all.finish([])
      parts = all.made
      return place(0, length(), parts, loose)
    }

    const count = (list: readonly Part[]) => list.reduce((total, part) => total + part.rows.length, 0)
    // The older page and the part it joins, then each part whose messages now follow something else.
    const head: Part[] = []
    let passed = 0
    let carry = parts[0]!.before
    let from = 0
    if (older > 0) {
      do {
        const to = older + covers(parts.slice(0, passed + 1))
        const run = build(messages.slice(from, to), carry, input)
        run.close()
        head.push(...run.made)
        carry = run.after
        from = to
        passed++
      } while (passed < kept && !sameCarry(carry, parts[passed]!.before))
    }
    const middle = parts.slice(passed, kept)
    const tail = build(messages.slice(older + covers(parts.slice(0, kept))), middle.at(-1)?.after ?? carry, input)
    const loose = tail.finish([...head, ...middle])
    const start = count(parts.slice(0, kept))
    place(start, length() - start, tail.made, loose)
    if (head.length) place(0, count(parts.slice(0, passed)), head)
    parts = [...head, ...middle, ...tail.made]
  }

  return {
    update,
    /** A message changed, so its part no longer holds. */
    edit: (messageID: string) => void edited.add(messageID),
    /** The transcript was replaced: nothing holds. */
    reset() {
      parts = []
      last = undefined
      partOf.clear()
      edited.clear()
    },
  }
}

/** Whether a message's first entry ends any group or stretch before it and joins none. */
function standsAlone(first: ProjectionEntry | undefined, message: SessionMessageInfo, rules: RowRules) {
  // Whether an idle marker draws its error depends on what came before it.
  if (!first || message.type === "idle" || first.path?.length || first.closesPrevious === false) return false
  if (rules.verbosity !== "low" || !rules.activityItem) return true
  return stretchRole(rules.activityItem, () => message)(first) === "end"
}

function sameRules(a: RowRules, b: RowRules) {
  return (
    a.turnTokens === b.turnTokens &&
    a.verbosity === b.verbosity &&
    a.activityItem === b.activityItem &&
    a.legacy === b.legacy
  )
}

function sameCarry(a: Carry, b: Carry) {
  return (
    a.shownError?.type === b.shownError?.type &&
    a.shownError?.message === b.shownError?.message &&
    a.steps.length === b.steps.length &&
    a.steps.every((step, index) => step.id === b.steps[index]!.id) &&
    a.previousTurnCache?.read === b.previousTurnCache?.read &&
    a.previousTurnCache?.model.providerID === b.previousTurnCache?.model.providerID &&
    a.previousTurnCache?.model.id === b.previousTurnCache?.model.id &&
    a.previousTurnCache?.model.variant === b.previousTurnCache?.model.variant
  )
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
  messages: readonly SessionMessageInfo[],
  activityItem: ActivityItem,
): ProjectionEntry[] {
  const byID = new Map(messages.map((message) => [message.id, message]))
  const role = stretchRole(activityItem, (id) => byID.get(id))
  const work = (item: ProjectionEntry) => role(item) === "work"
  const notice = (item: ProjectionEntry) => role(item) === "notice"
  const footer = (item: ProjectionEntry) => item.entry.type === "assistant-footer" && role(item) === "quiet"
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

function stretchRole(activityItem: ActivityItem, message: (id: string) => SessionMessageInfo | undefined) {
  return (item: ProjectionEntry): StretchRole => {
    if (item.path?.[0] === "activity") return "work"
    if (item.entry.type === "turn-usage") return "quiet"
    // A notice still in the inbox (it came while a step runs; the next step takes it) joins too: it counts in the line
    // from the moment it comes, not from the moment the model reads it.
    if (item.entry.type === "message") {
      const found = message(item.entry.messageID)
      return found && activityNouns(activityItem, found).length > 0 ? "notice" : "end"
    }
    if (item.entry.type !== "assistant-footer") return "end"
    const found = message(item.entry.messageID)
    return found?.type === "assistant" && !found.error && !found.retry ? "quiet" : "end"
  }
}

function hasTokenUsage(
  message: SessionMessageAssistant,
): message is SessionMessageAssistant & { tokens: NonNullable<SessionMessageAssistant["tokens"]> } {
  return message.tokens !== undefined && tokenTotal(message.tokens) > 0
}

function tokenTotal(tokens: NonNullable<SessionMessageAssistant["tokens"]>) {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write
}
