export * as TranscriptMap from "./transcript-map"

import type { SessionOutlineEntry } from "@opencode/client"
import type { SessionEntry, SessionNode, SessionRow } from "./grouping/session"
import { stretches, type StretchRole } from "./grouping/stretch"

/**
 * The transcript map: a session read as one collapsed line per turn (a prompt, an agent's run of steps, a run of notices) from
 * its outline, which carries each message's kind, time, one-line summary and a step's counts but never its body.
 */

export type TurnKind = "user" | "agent" | "notice" | "compaction"

export type Turn = {
  /** The message the transcript scrolls to: the prompt, the notice, or the agent run's first step. */
  readonly id: string
  readonly kind: TurnKind
  /** When the turn reads as happening: a prompt or notice when sent, an agent run when its last step ended. */
  readonly time: number
  /** Who the line names: `you`, `agent`, or a notice's sender (`subagent`, `monitor`, `message`, …). */
  readonly who: string
  /** One line: a prompt's first line, a notice's title, the first sentence of an agent run's final text. */
  readonly gist: string
  /** An agent run's tool calls. */
  readonly tools: number
  /** An agent run's thoughts. */
  readonly thoughts: number
  /** A notice's sender as the server names it (`subagent`, `shell`, `mail`, `wake`, …). */
  readonly source?: string
  /**
   * A run of notices with nothing drawn between, folded to one line as the transcript folds it, or the notices an
   * agent's line counts (they stand in its stretch): each one's title.
   */
  readonly notices?: readonly string[]
  /** The notices a line counts, by who sent them and how a stop notice ended (`2 shells finished`, `1 notice`). */
  readonly tally?: readonly NoticeCount[]
}

/**
 * One line of the map: a day's dim label where the day changes, the blank line the transcript keeps above each
 * prompt, or a turn.
 */
/** One count of a line's notices: its words, and how the stop notices it counts ended. */
export type NoticeCount = { readonly text: string; readonly state?: NoticeState }

export type MapRow =
  | { readonly type: "day"; readonly label: string }
  | { readonly type: "gap" }
  | { readonly type: "turn"; readonly turn: Turn }

const NOTICE_SOURCES: Record<string, string> = {
  subagent: "subagent",
  mail: "message",
  questions: "answer",
  shell: "shell",
}

/** Wake notices name their kind first (`monitor w1 matched · …`, `job j2 done`); others say `wake`. */
const WAKE_KINDS = new Set(["monitor", "wake", "job", "notice", "latch", "alarm"])

/**
 * The work an agent run collapses to, then the notices its line counts: `2 thoughts, 3 tools, 1 shell failed`, empty
 * when it did none. A notice run's tally is its gist, not work.
 */
export function work(turn: Pick<Turn, "thoughts" | "tools" | "tally"> & { readonly kind?: TurnKind }) {
  const count = (value: number, noun: string) => (value > 0 ? [`${value} ${noun}${value === 1 ? "" : "s"}`] : [])
  return [
    ...count(turn.thoughts, "thought"),
    ...count(turn.tools, "tool"),
    ...(turn.tally && turn.kind !== "notice" ? [tallyText(turn.tally)] : []),
  ].join(", ")
}

function noticeWho(entry: SessionOutlineEntry) {
  if (entry.type === "system") return "system"
  if (entry.source === "wake") {
    const word = entry.summary?.split(/\s/, 1)[0] ?? ""
    return WAKE_KINDS.has(word) ? word : "wake"
  }
  if (entry.source && NOTICE_SOURCES[entry.source]) return NOTICE_SOURCES[entry.source]!
  // Prime's own notices (queue checks, lands) carry no source but say what they are first.
  if (entry.summary?.startsWith("Queue check")) return "queue"
  return "notice"
}

/**
 * One outline entry as the transcript's stretch rule reads it (grouping/stretch.ts): a step's calls and thoughts are
 * work and its text, drawn after them, ends the stretch, so a step that did both is read as two items.
 */
type Item = { readonly entry: SessionOutlineEntry; readonly as: "work" | "text" | "other" }

function items(entries: readonly SessionOutlineEntry[]): Item[] {
  return entries.flatMap((entry): Item[] => {
    if (entry.type !== "assistant") return [{ entry, as: "other" }]
    const worked = (entry.tools ?? 0) + (entry.thoughts ?? 0) > 0
    return [
      ...(worked ? [{ entry, as: "work" as const }] : []),
      ...(entry.summary || !worked ? [{ entry, as: "text" as const }] : []),
    ]
  })
}

function role(item: Item): StretchRole {
  if (item.as === "work") return "work"
  const { entry } = item
  // A step that wrote nothing (an empty reply a notice woke) draws nothing; one that wrote text draws it.
  if (item.as === "text") return entry.summary ? "end" : "quiet"
  if (entry.type === "idle") return "quiet"
  const turn = inputTurn(entry)
  // A notice without a title, a model switch and the rest the transcript draws no row for.
  if (!turn) return "quiet"
  return turn.kind === "notice" ? "notice" : "end"
}

/**
 * Builds the turns of a session's outline, oldest first, on the transcript's stretch rule (grouping/stretch.ts): a
 * stretch with work is one agent line, its notices counted in it wherever they stand, past the end of a turn and the
 * empty replies a notice woke; a stretch of notices alone is one notice line. An agent's run of steps stays one turn
 * across the text between its steps, until an idle marker or an input ends it.
 */
export function turns(entries: readonly SessionOutlineEntry[]): Turn[] {
  const result: Turn[] = []
  // The agent run still collecting steps: an idle marker or an input ends it.
  let run:
    | { index: number; summary?: string; tools: number; thoughts: number; end: number; notices: Turn[] }
    | undefined
  let open = false
  const close = () => {
    if (!run) return
    const notices = run.notices
    result[run.index] = {
      ...result[run.index]!,
      time: run.end,
      gist: run.summary ?? "",
      tools: run.tools,
      thoughts: run.thoughts,
      ...(notices.length > 0 ? { notices: notices.map((turn) => turn.gist), tally: tally(notices) } : {}),
    }
  }
  const agent = (id: string, time: number) => {
    if (run && open) return run
    close()
    run = { index: result.length, tools: 0, thoughts: 0, end: time, notices: [] }
    open = true
    result.push({ id, kind: "agent", time, who: "agent", gist: "", tools: 0, thoughts: 0 })
    return run
  }
  for (const segment of stretches(items(entries), role)) {
    if (segment.type === "end") {
      const { entry } = segment.item
      if (segment.item.as === "text") {
        const current = agent(entry.id, entry.time)
        current.summary = entry.summary
        current.end = entry.completed ?? entry.time
        continue
      }
      close()
      run = undefined
      open = false
      const turn = inputTurn(entry)
      if (turn) result.push(turn)
      continue
    }
    const notices = segment.items.flatMap((item) => {
      if (item.as !== "other" || item.entry.type === "idle") return []
      const turn = inputTurn(item.entry)
      return turn?.kind === "notice" ? [turn] : []
    })
    if (!segment.work) {
      // Notices alone: one line, as the transcript's notice run; the run they follow is over.
      close()
      run = undefined
      open = false
      if (notices.length > 0) result.push(notices.length === 1 ? notices[0]! : noticeRun(notices))
      continue
    }
    // The line starts at the stretch's first row that counts in it; a turn that ended before its first work (an idle
    // marker) is over, so the work starts a line of its own, the notices before it on it.
    const shown = segment.items.find((item) => item.as === "work" || role(item) === "notice")!.entry
    let current: typeof run
    for (const item of segment.items) {
      if (item.entry.type === "idle") open = false
      if (item.as !== "work") continue
      current ??= agent(shown.id, shown.time)
      open = true
      current.tools += item.entry.tools ?? 0
      current.thoughts += item.entry.thoughts ?? 0
      current.end = item.entry.completed ?? item.entry.time
    }
    current!.notices.push(...notices)
    current!.end = Math.max(current!.end, ...notices.map((turn) => turn.time))
  }
  close()
  return result
}

/**
 * The index in `list` of the turn holding message `messageID`: the last turn that starts at or before it in the
 * outline's order, or -1 when the outline does not hold it. The order is the session's, not the ids': a notice queued
 * long before it arrives keeps the id it was made with.
 */
export function holding(list: readonly Turn[], entries: readonly SessionOutlineEntry[], messageID: string) {
  const position = new Map(entries.map((entry, index) => [entry.id, index]))
  const at = position.get(messageID)
  if (at === undefined) return -1
  return list.findLastIndex((turn) => (position.get(turn.id) ?? Infinity) <= at)
}

/**
 * Notices next to each other as one line, the transcript's notice run: the first one's place, the last one's time,
 * and a tally of who sent them (`11 notices, 2 monitors`), largest first, a failure last.
 */
const RANK: Record<string, number> = { cancelled: 1, failed: 2 }

/**
 * Who sent `list`, counted, largest first, a stop notice by how it ended (`11 notices, 2 monitors, 1 shell failed`):
 * what ended badly last, so a failure keeps its count where the line reads it.
 */
function tally(list: readonly Turn[]): NoticeCount[] {
  const counts = new Map<string, { noun: string; state?: NoticeState; count: number }>()
  for (const turn of list) {
    const stop = completion(turn)
    const noun = stop ? stop.actor.toLowerCase() : turn.who
    const key = `${noun}|${stop?.state ?? ""}`
    const found = counts.get(key) ?? { noun, ...(stop ? { state: stop.state } : {}), count: 0 }
    counts.set(key, { ...found, count: found.count + 1 })
  }
  return [...counts.values()]
    .sort((a, b) => (RANK[a.state ?? ""] ?? 0) - (RANK[b.state ?? ""] ?? 0) || b.count - a.count)
    .map(({ noun, state, count }) => ({
      text: `${count} ${noun}${count === 1 ? "" : "s"}${state ? ` ${state}` : ""}`,
      ...(state ? { state } : {}),
    }))
}

/** A tally's counts with the tone each reads in: a failure's the error tone, a cancel's the warning tone. */
export const noticeTones = (counts: readonly NoticeCount[]) =>
  counts.map((count) => ({
    text: count.text,
    ...(count.state === "failed"
      ? { tone: "error" as const }
      : count.state === "cancelled"
        ? { tone: "warning" as const }
        : {}),
  }))

/** A tally as the line words it. */
export const tallyText = (counts: readonly NoticeCount[]) => counts.map((count) => count.text).join(", ")

function noticeRun(list: readonly Turn[]): Turn {
  const counts = new Set(list.map((turn) => turn.who))
  const tallied = tally(list)
  const gist = tallyText(tallied)
  const sources = new Set(list.map((turn) => turn.source))
  return {
    ...list[0]!,
    time: list.at(-1)!.time,
    who: counts.size === 1 ? list[0]!.who : "notice",
    gist,
    source: sources.size === 1 ? list[0]!.source : undefined,
    notices: list.map((turn) => turn.gist),
    tally: tallied,
  }
}

function inputTurn(entry: SessionOutlineEntry): Turn | undefined {
  const base = { id: entry.id, time: entry.time, tools: 0, thoughts: 0 }
  const summary = entry.summary ?? ""
  switch (entry.type) {
    case "user":
      return { ...base, kind: "user", who: "you", gist: summary || "(attachment)" }
    case "shell":
      return { ...base, kind: "user", who: "you", gist: `!${summary}` }
    case "skill":
      return { ...base, kind: "user", who: "you", gist: `/${summary || "skill"}` }
    // A notice without a title is model-facing only; the transcript does not show it either.
    case "synthetic":
    case "system":
      if (!summary) return undefined
      return { ...base, kind: "notice", who: noticeWho(entry), gist: summary, source: entry.source }
    case "compaction":
      return { ...base, kind: "compaction", who: "compaction", gist: "Compaction" }
    default:
      return undefined
  }
}

const pad = (value: number) => String(value).padStart(2, "0")

/** `14:05`, local time: what a filter also matches. */
export function clock24(time: number) {
  const date = new Date(time)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// Built once: a map of thousands of turns formats each of them.
const formats = {
  time: new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", hour12: true }),
  generic: new Intl.DateTimeFormat("en-US", { timeZoneName: "shortGeneric" }),
  short: new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }),
}

// The zone's name by its offset from UTC: a session's turns share one or two (daylight saving), so each is read once.
const zones = new Map<number, string>()

/** A zone's short name: the generic one where it is short (`ET`, `PT`), else the standard one (`UTC`, `GMT+1`). */
function zone(time: number) {
  const offset = new Date(time).getTimezoneOffset()
  const known = zones.get(offset)
  if (known !== undefined) return known
  const name = (format: Intl.DateTimeFormat) =>
    format.formatToParts(time).find((part) => part.type === "timeZoneName")?.value ?? ""
  const generic = name(formats.generic)
  const label = /^[A-Z]{1,4}$/.test(generic) ? generic : name(formats.short)
  zones.set(offset, label)
  return label
}

/** `12:02 PM ET`, local time, as the transcript writes a turn's end. */
export function clock(time: number) {
  // ICU puts a narrow no-break space before AM/PM; the row reads a plain one.
  return `${formats.time.format(time).replaceAll("\u202f", " ")} ${zone(time)}`
}

/** `Tue Nov 17`, local date. */
export function day(time: number) {
  return new Date(time).toDateString().slice(0, 10)
}

/**
 * The map's lines: the turns, a day label above the first turn of each day, and a blank line above each prompt that
 * follows other turns, so each exchange reads as a block the way the transcript spaces it.
 */
export function rows(list: readonly Turn[]): MapRow[] {
  const result: MapRow[] = []
  let current: string | undefined
  for (const turn of list) {
    const label = day(turn.time)
    if (label !== current) {
      if (result.length > 0) result.push({ type: "gap" })
      current = label
      result.push({ type: "day", label })
    } else if (turn.kind === "user" && result.length > 0) result.push({ type: "gap" })
    result.push({ type: "turn", turn })
  }
  return result
}

export type NoticeState = "finished" | "failed" | "cancelled"

/**
 * A worker's or shell's stop notice, as its title (`Implementor finished · fix csv`) says it: who, how it ended, and
 * its task. Other notices are not one.
 */
export function completion(turn: Pick<Turn, "kind" | "source" | "gist">) {
  if (turn.kind !== "notice" || (turn.source !== "subagent" && turn.source !== "shell")) return undefined
  const match = /^(.+?) (finished|failed|cancelled)(?: · (.*))?$/s.exec(turn.gist)
  if (!match) return undefined
  return { actor: match[1]!, state: match[2] as NoticeState, task: match[3] ?? "" }
}

/** What a filter matches a turn by: its time (`03:`, `14:05`, `2:05 PM`), its day (`Nov 17`, `Tue`), who, its gist. */
export function searchText(turn: Turn) {
  return `${clock24(turn.time)} ${clock(turn.time)} ${day(turn.time)} ${turn.who} ${turn.gist} ${(turn.notices ?? []).join(" ")}`.toLowerCase()
}

function entryMessage(entry: SessionEntry) {
  if (entry.type === "part") return entry.ref.messageID
  if (entry.type === "message" || entry.type === "assistant-footer") return entry.messageID
}

/** The first message a transcript row shows (a group's first entry's), if it shows one. */
export function rowMessage(row: SessionRow | SessionNode): string | undefined {
  if (row.type === "group") {
    for (const child of row.children) {
      const found = rowMessage(child)
      if (found) return found
    }
    return undefined
  }
  if (row.type === "entry") return entryMessage(row.entry)
  return entryMessage(row) ?? (row.type === "turn-usage" ? row.messageIDs[0] : undefined)
}

/** Whether a transcript row shows any of a message: the message itself, one of its parts, or a group holding one. */
export function rowHoldsMessage(row: SessionRow | SessionNode, messageID: string): boolean {
  if (row.type === "group") return row.children.some((child) => rowHoldsMessage(child, messageID))
  if (row.type === "entry") return entryMessage(row.entry) === messageID
  return entryMessage(row) === messageID
}

/** Turns that hold every word of the query, in any order. */
export function filter(list: readonly Turn[], query: string, text = searchText) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return list
  // A day reads as two words (`Nov 17`); match the query whole first so the pair is not split across fields.
  const whole = query.trim().toLowerCase()
  return list.filter((turn) => {
    const haystack = text(turn)
    return haystack.includes(whole) || words.every((word) => haystack.includes(word))
  })
}
