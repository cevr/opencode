import { CliRenderEvents, LayoutEvents, type CliRenderer, type Renderable } from "@opentui/core"
import type { PartRef, SessionEntry, SessionNode } from "./grouping/session"

export type AnchorTarget = { type: "part"; ref: PartRef } | { type: "group"; groupID: string }

/** A group header that folds its group: the words its folded row reads, read only when asked for. */
export type AnchorFold = { words: () => string; narrow: () => string }

/** An anchor with its row's place on screen: `y` and `height` are the measured ones, so reading them asks nothing. */
type MeasuredAnchor = Anchor & { y: number; height: number }

type Anchor = {
  target: AnchorTarget
  node: Pick<Renderable, "y" | "height" | "isDestroyed">
  /** With the header's own renderable, which a fold scrolls to. */
  fold?: AnchorFold & { anchor: Renderable }
}

export function anchorKey(target: AnchorTarget) {
  return target.type === "part"
    ? JSON.stringify(["part", target.ref.messageID, target.ref.partID])
    : JSON.stringify(["group", target.groupID])
}

/** Whole non-assistant messages have one canonical UI body part. Derived
 * footer/usage rows use the preceding entry as their scroll reference. */
export function entryRef(entry: SessionEntry): PartRef | undefined {
  // Saved identities must not follow an in-place Solid store reconciliation.
  if (entry.type === "part") return { messageID: entry.ref.messageID, partID: entry.ref.partID }
  if (entry.type === "message") return { messageID: entry.messageID, partID: "message" }
}

export function groupID(node: Extract<SessionNode, { type: "group" }>, level: number) {
  const ref = firstRef(node.children)
  return ref && JSON.stringify([ref.messageID, ref.partID, node.kind, level])
}

function firstRef(nodes: readonly SessionNode[]): PartRef | undefined {
  for (const node of nodes) {
    const ref = node.type === "entry" ? entryRef(node.entry) : firstRef(node.children)
    if (ref) return ref
  }
}

export function containsAnchor(
  node: SessionEntry | Extract<SessionNode, { type: "group" }>,
  target: AnchorTarget,
  level = 0,
): boolean {
  if (node.type === "group") {
    if (target.type === "group" && groupID(node, level) === target.groupID) return true
    return node.children.some((child) =>
      containsAnchor(child.type === "entry" ? child.entry : child, target, level + 1),
    )
  }
  const ref = entryRef(node)
  return target.type === "part" && ref?.messageID === target.ref.messageID && ref.partID === target.ref.partID
}

/**
 * Only mounted parts and actual group headers register. Geometry stays in OpenTUI, and one measurement of every
 * mounted row is shared by all readers until a row registers or leaves, or a layout runs. A scroll moves every row by
 * the same amount, so it shifts the measured places and measures nothing.
 */
export function createTimelineAnchors() {
  const entries = new Map<string, Anchor>()
  // Without a followed layout nothing says when a measurement goes stale, so each read measures.
  let origin: (() => number) | undefined
  let settled = false
  let kept: { top: number; rows: readonly MeasuredAnchor[] } | undefined
  const drop = () => {
    kept = undefined
  }
  const relayout = () => {
    settled = false
    drop()
  }
  const settle = () => {
    if (origin) settled = true
  }
  const measure = (): readonly MeasuredAnchor[] =>
    [...entries.values()]
      .flatMap((anchor) => {
        if (anchor.node.isDestroyed) return []
        const height = anchor.node.height
        return height > 0 ? [{ ...anchor, height, y: anchor.node.y }] : []
      })
      .sort((a, b) => a.y - b.y)
  const list = (): readonly MeasuredAnchor[] => {
    const top = origin?.() ?? 0
    const last = kept
    const rows = !last
      ? measure()
      : last.top === top
        ? last.rows
        : last.rows.map((row) => ({ ...row, y: row.y + top - last.top }))
    if (settled) kept = { top, rows }
    return rows.some((row) => row.node.isDestroyed) ? rows.filter((row) => !row.node.isDestroyed) : rows
  }
  return {
    /** Keeps measurements between the layouts of `renderer`. `top` is the screen row the scrolled content starts on. */
    follow(renderer: CliRenderer, top: () => number) {
      relayout()
      origin = top
      renderer.root.on(LayoutEvents.LAYOUT_CHANGED, relayout)
      renderer.on(CliRenderEvents.FRAME, settle)
      return () => {
        relayout()
        origin = undefined
        renderer.root.off(LayoutEvents.LAYOUT_CHANGED, relayout)
        renderer.off(CliRenderEvents.FRAME, settle)
      }
    },
    /**
     * The frame's layout is readable, as in a scroll box's `afterLayout`. The layout event comes before that, while
     * rows still read their old places, so nothing measured in between is kept. A finished frame settles by itself.
     */
    settle,
    register(anchor: Anchor) {
      const key = anchorKey(anchor.target)
      entries.set(key, anchor)
      drop()
      return () => {
        if (entries.get(key) !== anchor) return
        entries.delete(key)
        drop()
      }
    },
    get(target: AnchorTarget) {
      const anchor = entries.get(anchorKey(target))
      return anchor && !anchor.node.isDestroyed && anchor.node.height > 0 ? anchor : undefined
    },
    forMessage(messageID: string) {
      return list().find((anchor) => anchor.target.type === "part" && anchor.target.ref.messageID === messageID)
    },
    messagePositions() {
      const seen = new Set<string>()
      return list().flatMap((anchor) => {
        if (anchor.target.type !== "part" || seen.has(anchor.target.ref.messageID)) return []
        const id = anchor.target.ref.messageID
        seen.add(id)
        return [{ id, y: anchor.y }]
      })
    },
    /** The mounted group headers that fold their group, in row order. */
    folds() {
      return list().flatMap((anchor) =>
        anchor.target.type === "group" && anchor.fold
          ? [{ groupID: anchor.target.groupID, y: anchor.y, height: anchor.height, fold: anchor.fold }]
          : [],
      )
    },
    list,
  }
}
