import { createEffect, createSignal, onCleanup, untrack, type Accessor } from "solid-js"
import { createRetentionIndex, type RetentionEntry, type RetentionSession } from "./retention-index"

export function createSessionRetention(input: {
  session: RetentionSession
  current: Accessor<string | undefined>
  keep: Accessor<readonly string[]>
  limit: number
  /**
   * Inside a retained family, drop the transcript of a descendant that has been idle this long. The
   * viewed session, its ancestors, kept sessions and any session `working` names keep theirs. A dropped
   * transcript reloads when the session is viewed; a new run's events rebuild it from that run on.
   */
  idle?: {
    after: number
    working?: (sessionID: string) => boolean
    now?: () => number
  }
}) {
  let previous: string | undefined
  let recent: string[] = []
  let lastRetained = new Set<string>()
  let lastShown = new Set<string>()
  const index = createRetentionIndex({
    session: input.session,
    idle: input.idle !== undefined && input.session.message?.evict !== undefined,
    considered: (entry) => lastRetained.has(entry.root) && !lastShown.has(entry.id),
  })
  const [tick, setTick] = createSignal(0)
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))

  createEffect(() => {
    const viewed = input.current()
    const current = viewed === undefined ? undefined : input.session.root(viewed)
    const keep = new Set(input.keep().map((id) => input.session.root(id)))
    // Resolve again when metadata arrives, but only navigation advances recency.
    recent = [
      ...new Set([
        ...(viewed !== previous && current !== undefined ? [current] : []),
        ...recent.map((id) => input.session.root(id)),
      ]),
    ]
    previous = viewed
    const retained = new Set([...keep, ...recent.filter((id) => !keep.has(id)).slice(0, input.limit)])
    if (current !== undefined) retained.add(current)
    recent = recent.filter((id) => retained.has(id))

    // The list itself is not walked: reading it runs the pass whenever a session is listed, unlisted or updated.
    input.session.list()
    index.revision()
    const { count, families } = index
    const excluded = (root: string) => !retained.has(root)
    // A family that stops being retained is evicted once. After that, new descendants and non-retained sessions
    // repopulated by background turns need eviction even when their root was already evicted.
    const roots = new Set([...lastRetained].filter((root) => excluded(root) && families.has(root)))
    const changed = [...index.changed]
    changed.forEach((entry) => {
      if (!excluded(entry.root)) return
      const seen = entry.seen
      const settled = seen?.root === entry.root && !lastRetained.has(seen.root) && seen.count === count(entry.id)
      if (!settled) roots.add(entry.root)
    })
    untrack(() => roots.forEach((root) => input.session.evict(root)))
    const record = (entry: RetentionEntry) => {
      entry.seen = { root: entry.root, count: count(entry.id) }
      if (excluded(entry.root)) entry.settled = undefined
      if (entry.seen.count === 0) families.get(entry.root)?.loaded.delete(entry)
    }
    roots.forEach((root) => families.get(root)?.loaded.forEach(record))
    if (roots.size > 0) index.moved.forEach(record)
    changed.forEach(record)
    index.changed.clear()
    lastRetained = retained

    const idle = input.idle
    const evict = input.session.message?.evict
    if (!idle || !evict) return
    tick()
    const now = (idle.now ?? Date.now)()
    // The viewed session and its ancestors stay, so the transcript on screen and the way back to it keep theirs.
    const shown = new Set<string>(input.keep())
    let walk = viewed
    while (walk !== undefined && !shown.has(walk)) {
      shown.add(walk)
      walk = index.entries.get(walk)?.parent
    }
    lastShown = shown
    const considered = (entry: RetentionEntry) => !shown.has(entry.id) && !idle.working?.(entry.id)
    let next = Infinity
    const due: RetentionEntry[] = []
    retained.forEach((root) => {
      const family = families.get(root)
      if (!family) return
      // One read of `working` follows it even when no session below asks for it.
      for (const entry of family.idle) {
        if (shown.has(entry.id)) continue
        idle.working?.(entry.id)
        break
      }
      const waiting = family.waiting.findIndex((entry) => entry.since! + idle.after > now)
      family.waiting.splice(0, waiting === -1 ? family.waiting.length : waiting).forEach((entry) => {
        if (count(entry.id) > 0) family.overdue.add(entry)
      })
      family.overdue.forEach((entry) => {
        // The clock was set back: the window has not passed yet after all.
        if (entry.since! + idle.after > now) {
          family.overdue.delete(entry)
          return index.wait(entry)
        }
        const size = count(entry.id)
        if (size === 0) family.overdue.delete(entry)
        if (size === 0 || !considered(entry)) entry.settled = undefined
        // A transcript is dropped once per size, so a session whose kept rows survive eviction is not evicted again.
        else if (entry.settled !== size) due.push(entry)
      })
      const first = family.waiting.find(considered)
      if (first) next = Math.min(next, first.since! + idle.after)
    })
    changed.forEach((entry) => {
      if (!families.get(entry.root)?.overdue.has(entry)) entry.settled = undefined
    })
    untrack(() => due.forEach((entry) => evict(entry.id)))
    due.forEach((entry) => {
      entry.settled = count(entry.id)
      if (entry.settled === 0) families.get(entry.root)?.overdue.delete(entry)
    })
    clearTimeout(timer)
    timer = next === Infinity ? undefined : setTimeout(() => setTick((value) => value + 1), next - now)
  })
}
