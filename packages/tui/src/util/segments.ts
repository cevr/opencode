import { $TRACK, createMemo, createRoot, getOwner, onCleanup, untrack, type Accessor } from "solid-js"
import { unwrap } from "solid-js/store"

/** Items a segment holds at most. Past it, a change to one item derives this many again. */
const SEGMENT_SIZE = 64

type Segment<T, R> = { items: readonly T[]; value: Accessor<R>; dispose: () => void }

/**
 * What `derive` makes of a long store list, one result for each run of neighbouring items, in order. A list that
 * changes at one place, as when an older page joins its start, derives only the runs there; the rest keep their results
 * and what they follow. `derive` must not depend on where a run is cut.
 */
export function createSegments<T extends object, R>(
  list: Accessor<readonly T[]>,
  derive: (items: readonly T[]) => R,
): Accessor<readonly R[]> {
  const owner = getOwner()
  let segments: Segment<T, R>[] = []
  let previous: readonly T[] = []
  onCleanup(() => segments.forEach((segment) => segment.dispose()))

  const create = (items: readonly T[], proxies: readonly T[]) =>
    createRoot((dispose): Segment<T, R> => ({ items, dispose, value: createMemo(() => derive(proxies)) }), owner)

  const current = createMemo(() => {
    const source = list()
    // Follows the list's order and length, and not each place in it.
    source[$TRACK as unknown as number]
    return untrack(() => {
      const items = [...unwrap(source)]
      const shorter = Math.min(items.length, previous.length)
      let start = 0
      while (start < shorter && items[start] === previous[start]) start++
      if (start === items.length && start === previous.length) return segments
      let same = 0
      while (same < shorter - start && items[items.length - 1 - same] === previous[previous.length - 1 - same]) same++

      let first = 0
      let from = 0
      while (first < segments.length && from + segments[first]!.items.length <= start)
        from += segments[first++]!.items.length
      let last = segments.length
      let to = items.length
      while (last > first && items.length - to + segments[last - 1]!.items.length <= same)
        to -= segments[--last]!.items.length
      // A short neighbour joins the new run, so many small changes do not leave many small runs.
      const room = () => SEGMENT_SIZE - (to - from)
      if (first > 0 && segments[first - 1]!.items.length <= room()) from -= segments[--first]!.items.length
      if (last < segments.length && segments[last]!.items.length <= room()) to += segments[last++]!.items.length

      const made: Segment<T, R>[] = []
      for (let at = from; at < to; at += SEGMENT_SIZE) {
        const end = Math.min(to, at + SEGMENT_SIZE)
        made.push(
          create(
            items.slice(at, end),
            Array.from({ length: end - at }, (_, index) => source[at + index]!),
          ),
        )
      }
      segments.slice(first, last).forEach((segment) => segment.dispose())
      segments = [...segments.slice(0, first), ...made, ...segments.slice(last)]
      previous = items
      return segments
    })
  })
  return createMemo(() => current().map((segment) => segment.value()))
}
