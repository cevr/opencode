import { createComputed, createRoot, createSignal, getOwner, onCleanup, untrack } from "solid-js"
import type { Data } from "./data"

export type RetentionSession = Pick<Data["session"], "list" | "get" | "watch" | "root" | "evict" | "status"> & {
  message?: Partial<Pick<Data["session"]["message"], "list" | "evict">>
}

export type RetentionEntry = {
  readonly id: string
  root: string
  parent?: string
  /** When a descendant that is not running went idle. */
  since?: number
  /** The family root and transcript size as of the last pass that found this session changed. */
  seen?: { root: string; count: number }
  /** The transcript size the last pass left past the idle window. */
  settled?: number
}

export type RetentionFamily = {
  members: number
  /** Members with a transcript: the only ones whose recorded size an eviction can change. */
  loaded: Set<RetentionEntry>
  /** Descendants with an idle time that are not running. */
  idle: Set<RetentionEntry>
  /** The idle descendants whose window had not passed at the last pass, earliest first. */
  waiting: RetentionEntry[]
  /** Loaded descendants past their window. A pass evicts these, so only sessions it must keep stay here. */
  overdue: Set<RetentionEntry>
}

const compare = (a: RetentionEntry, b: RetentionEntry) =>
  a.since! - b.since! || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)

// Newest last is the common case, so an insertion looks there first.
function position(entries: RetentionEntry[], entry: RetentionEntry) {
  const last = entries.at(-1)
  if (!last || compare(last, entry) < 0) return entries.length
  let low = 0
  let high = entries.length
  while (low < high) {
    const middle = (low + high) >> 1
    if (compare(entries[middle]!, entry) < 0) low = middle + 1
    else high = middle
  }
  return low
}

/**
 * Follows each listed session on its own, so a retention pass reads the sessions that changed since the last
 * one instead of the whole list.
 */
export function createRetentionIndex(input: {
  session: RetentionSession
  /** Follow idle times and statuses, for the idle window. */
  idle: boolean
  /** Whether the last pass considered this session for the idle window. */
  considered: (entry: RetentionEntry) => boolean
}) {
  const entries = new Map<string, RetentionEntry>()
  const families = new Map<string, RetentionFamily>()
  /** Sessions listed, moved, or with a new idle state or transcript size since the last pass. */
  const changed = new Set<RetentionEntry>()
  /** Sessions whose root changed once listed: the data may still evict them with the family they left. */
  const moved = new Set<RetentionEntry>()
  const disposers = new Map<string, () => void>()
  const [revision, setRevision] = createSignal(0)
  const owner = getOwner()
  const count = (id: string) => input.session.message?.list?.(id).length ?? 0

  function wait(entry: RetentionEntry) {
    const waiting = families.get(entry.root)!.waiting
    waiting.splice(position(waiting, entry), 0, entry)
  }

  function clearIdle(entry: RetentionEntry) {
    const family = families.get(entry.root)
    if (!family?.idle.delete(entry)) return
    family.overdue.delete(entry)
    const at = position(family.waiting, entry)
    if (family.waiting[at] === entry) family.waiting.splice(at, 1)
  }

  function leave(entry: RetentionEntry) {
    clearIdle(entry)
    const family = families.get(entry.root)
    if (!family) return
    family.loaded.delete(entry)
    if (--family.members === 0) families.delete(entry.root)
  }

  function join(entry: RetentionEntry) {
    const family = families.get(entry.root)
    if (family) family.members++
    else families.set(entry.root, { members: 1, loaded: new Set(), idle: new Set(), waiting: [], overdue: new Set() })
  }

  function follow(id: string) {
    const entry: RetentionEntry = { id, root: id }
    entries.set(id, entry)
    join(entry)
    let first = true
    let idleTime: number | undefined
    let running = false
    let size = 0
    createComputed(() => {
      const info = input.session.get(id)
      if (!info) return
      const root = input.session.root(id)
      const parent = info.parentID
      const nextIdle = input.idle && parent ? info.time.idle : undefined
      const nextRunning = nextIdle !== undefined && input.session.status(id) === "running"
      const nextSize = count(id)
      const placed = root !== entry.root || parent !== entry.parent
      const timed = nextIdle !== idleTime || nextRunning !== running
      // A transcript that changes size alone waits for the next pass, as it always has.
      const rerun = !first && (placed || (timed && input.considered(entry)))
      if (placed || timed) {
        clearIdle(entry)
        if (root !== entry.root) {
          leave(entry)
          if (!first) moved.add(entry)
          entry.root = root
          join(entry)
        }
        entry.parent = parent
        entry.since = nextRunning ? undefined : nextIdle
        if (entry.since !== undefined) {
          families.get(root)!.idle.add(entry)
          wait(entry)
        }
      }
      const family = families.get(root)!
      if (nextSize > 0) family.loaded.add(entry)
      // An idle session outside `waiting` is past its window, so its new transcript is due.
      if (nextSize > 0 && family.idle.has(entry) && family.waiting[position(family.waiting, entry)] !== entry)
        family.overdue.add(entry)
      if (first || placed || timed || nextSize !== size) changed.add(entry)
      first = false
      idleTime = nextIdle
      running = nextRunning
      size = nextSize
      if (rerun) setRevision((value) => value + 1)
    })
  }

  function update(id: string) {
    const entry = entries.get(id)
    if (untrack(() => input.session.get(id))) {
      if (!entry)
        disposers.set(
          id,
          createRoot((dispose) => (follow(id), dispose), owner),
        )
      return
    }
    if (!entry) return
    disposers.get(id)?.()
    disposers.delete(id)
    leave(entry)
    entries.delete(id)
    moved.delete(entry)
    changed.delete(entry)
  }

  untrack(() => input.session.list().forEach((session) => update(session.id)))
  const unwatch = input.session.watch(update)
  onCleanup(() => {
    unwatch()
    disposers.forEach((dispose) => dispose())
  })

  return { entries, families, changed, moved, revision, wait, count: (id: string) => untrack(() => count(id)) }
}
