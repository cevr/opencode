import type {
  SessionMessageAssistant,
  SessionMessageAssistantReasoning,
  SessionMessageAssistantTool,
  SessionMessageInfo,
} from "@opencode/client"
import { canonicalToolName, executeCalls } from "../../util/tool-display"
import { visitEntries } from "./anchor-view"
import {
  instructionPaths,
  activityNouns,
  type ActivityItem,
  type ActivityNoun,
  type PartRef,
  type SessionEntry,
  type SessionNode,
} from "./grouping/session"
import { reasoningContent } from "./message-parts"
import { resolvePart } from "./rows"

type Item = {
  message: SessionMessageAssistant
  part: SessionMessageAssistantReasoning | SessionMessageAssistantTool
}

/** Whether a session is still running, for subagents whose tool call returned while the child works on. */
type SessionRunning = (sessionID: string) => boolean

/**
 * Summary for an activity group's subtree; permission-blocked tools are left out.
 * With nothing to count yet, a live thought labels it "Thinking…"; a code cell that has called nothing yet leaves it
 * unlabeled, so no row shows and the turn's own loader speaks for it. With a plugin's notice rule (`activityItem`), whose
 * row holds a whole stretch of work, a live thought counts and the row neither spins nor says "Thinking…": the turn's
 * loader speaks for work in flight. `width`, the cells the label may take, folds a long label (`fitActivity`).
 */
export function summarizeActivity(
  node: Extract<SessionNode, { type: "group" }>,
  message: (messageID: string) => SessionMessageInfo | undefined,
  pending: readonly PartRef[],
  closed: boolean,
  activityItem?: ActivityItem,
  width?: number,
  running: SessionRunning = () => false,
) {
  const entries: SessionEntry[] = []
  visitEntries(node.children, (entry) => entries.push(entry))
  const items = entries.flatMap((entry) => {
    if (entry.type !== "part") return []
    if (pending.some((ref) => ref.messageID === entry.ref.messageID && ref.partID === entry.ref.partID)) return []
    const item = message(entry.ref.messageID)
    if (item?.type !== "assistant") return []
    const part = resolvePart(item, entry.ref.partID)
    return part?.type === "reasoning" || part?.type === "tool" ? [{ entry, message: item, part }] : []
  })
  const files = new Set(
    entries.flatMap((entry) => (entry.type === "message" ? instructionPaths(message(entry.messageID)) : [])),
  )
  // Notices that joined the row (the layout's `transcript.activityItem`), which no instruction file counts.
  const notices = entries.flatMap((entry) => {
    if (entry.type !== "message") return []
    const item = message(entry.messageID)
    const nouns = item && instructionPaths(item).length === 0 ? activityNouns(activityItem, item) : []
    return nouns.length > 0 ? [nouns] : []
  })
  const stretch = activityItem !== undefined
  const summary = activitySummary(items, files.size, closed, running, notices, width, stretch)
  const thinking = items.find((item) => item.part.type === "reasoning" && isActive(item, closed, running))
  if (stretch) return { ...summary, spinner: false }
  const label = summary.label || (thinking ? busyLabel(thinking.part) : "")
  return {
    ...summary,
    label,
    pieces: summary.label ? summary.pieces : [{ text: label, count: 0 }],
    spinner: summary.active,
  }
}

/** Status for a running item, independent of its details, so it doesn't flicker as they arrive. */
export function busyLabel(part: Item["part"]) {
  if (part.type === "reasoning") return "Thinking…"
  const name = canonicalToolName(part.name)
  const noun = name === "shell" ? "command" : name === "execute" ? "code" : name
  return `${part.state.status === "streaming" ? "Preparing" : "Running"} ${noun}…`
}

/** One count of an activity row's label, painted in a failure's or a cancel's tone when it has one. */
export type ActivityPiece = { readonly text: string; readonly count: number; readonly tone?: "error" | "warning" }

/**
 * Low verbosity's activity summary, e.g. "3 commands, 1 edit, 2 thoughts, 4 reads".
 * The label counts calls, running ones too, so a command still running is named; a thought counts once finished (any
 * with words when `live`), and `active` reports anything still running.
 * A code cell (code-mode `execute`, Prime's `kernel`) counts its nested calls rather than itself.
 * Instructions count distinct loaded files, matching the instruction subgroup.
 * Notices that joined the group count after the calls, each kind once by its own words: the largest count first,
 * then the cancelled, the failures last. `notices` holds each notice's words; a notice may count several kinds.
 */
export function activitySummary(
  items: readonly Item[],
  instructions: number,
  closed = false,
  running: SessionRunning = () => false,
  notices: readonly (ActivityNoun | readonly ActivityNoun[])[] = [],
  width?: number,
  live = false,
) {
  const counts = { command: 0, edit: 0, thought: 0, read: 0, tool: 0, instruction: instructions }
  const count = (tool: string) => {
    const name = canonicalToolName(tool)
    if (name === "shell") counts.command++
    else if (name === "read") counts.read++
    else if (name === "edit" || name === "write" || name === "patch") counts.edit++
    else counts.tool++
  }
  items.forEach((item) => {
    if (item.part.type === "reasoning") {
      // Redacted-only reasoning renders nothing, so it isn't a visible thought.
      if ((live || !isActive(item, closed, running)) && reasoningContent(item.part)) counts.thought++
      return
    }
    const calls = cellCalls(item.part)
    if (calls) {
      calls.forEach((call) => count(call.tool))
      // With no nested calls to count, a finished cell counts as itself.
      if (calls.length === 0 && !isActive(item, closed, running)) counts.tool++
      return
    }
    count(item.part.name)
  })
  const plural = (count: number, one: string, other: string) => `${count} ${count === 1 ? one : other}`
  const calls = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([name, count]): ActivityPiece => ({ text: plural(count, name, `${name}s`), count }))
  const kinds = new Map<string, { noun: ActivityNoun; count: number }>()
  const lists = notices.map((nouns) => ("one" in nouns ? [nouns] : nouns))
  lists.flat().forEach((noun) => {
    const key = `${noun.tone ?? ""} ${noun.one}`
    kinds.set(key, { noun, count: (kinds.get(key)?.count ?? 0) + (noun.count ?? 1) })
  })
  const rank = (tone?: string) => (tone === "error" ? 2 : tone === "warning" ? 1 : 0)
  const joined = [...kinds.values()]
    .sort((a, b) => rank(a.noun.tone) - rank(b.noun.tone) || b.count - a.count)
    .map(({ noun, count }): ActivityPiece => ({ text: plural(count, noun.one, noun.other), count, tone: noun.tone }))
  const plainNotices = lists.filter((nouns) => nouns.some((noun) => !noun.tone)).length
  const pieces = fitActivity(calls, joined, plainNotices, width)
  return {
    label: pieces.map((piece) => piece.text).join(", "),
    pieces,
    active: items.some((item) => isActive(item, closed, running)),
  }
}

/**
 * A label that fits `width` cells: as it is; else the notices that neither failed nor were cancelled counted as one
 * ("3 notices"); else, past that, the smallest call counts dropped for "…", the largest kept longest. A failure or a
 * cancel is never dropped. Without a width, as it is.
 */
export function fitActivity(
  calls: readonly ActivityPiece[],
  notices: readonly ActivityPiece[],
  plainNotices: number,
  width?: number,
): ActivityPiece[] {
  const wide = (pieces: readonly ActivityPiece[]) =>
    width !== undefined && pieces.map((piece) => piece.text).join(", ").length > width
  const whole = [...calls, ...notices]
  if (!wide(whole)) return whole
  const flagged = notices.filter((piece) => piece.tone)
  const counted: ActivityPiece[] =
    plainNotices > 0
      ? [{ text: `${plainNotices} ${plainNotices === 1 ? "notice" : "notices"}`, count: plainNotices }]
      : []
  const tail = [...counted, ...flagged]
  if (!wide([...calls, ...tail])) return [...calls, ...tail]
  const kept = [...calls]
  const more: ActivityPiece = { text: "…", count: 0 }
  while (kept.length > 0 && wide([...kept, more, ...tail])) {
    // Of equal counts the later goes first: commands outlast edits, thoughts, reads and tools.
    const smallest = kept.reduce((low, piece) => (piece.count <= low.count ? piece : low))
    kept.splice(kept.lastIndexOf(smallest), 1)
  }
  return [...kept, ...(kept.length < calls.length ? [more] : []), ...tail]
}

/** A code cell's nested calls: code mode's `execute` keeps them in `toolCalls`, Prime's `kernel` in `operations`. */
function cellCalls(part: SessionMessageAssistantTool) {
  const name = canonicalToolName(part.name)
  if (name !== "execute" && name !== "kernel") return
  if (part.state.status === "streaming") return []
  return executeCalls(part.state.metadata?.[name === "execute" ? "toolCalls" : "operations"])
}

function isActive(item: Item, closed: boolean, running: SessionRunning) {
  if (item.part.type === "reasoning")
    return !closed && item.part.time?.completed === undefined && item.message.time.completed === undefined
  if (item.part.state.status === "streaming" || item.part.state.status === "running") return true
  // A subagent's call completes once the child starts; it stays active while the child session runs.
  if (item.part.state.status !== "completed" || canonicalToolName(item.part.name) !== "subagent") return false
  const sessionID = item.part.state.metadata?.sessionID
  return typeof sessionID === "string" && running(sessionID)
}
