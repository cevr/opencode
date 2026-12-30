import { createComputed, createSignal, untrack, type Accessor, type Signal } from "solid-js"
import type { SessionRow } from "./grouping/session"

/**
 * What each mounted row takes from its place: the row above it, and the message whose first row it is. Each row follows
 * its own answer and not its index, which an older page moves for every row at once.
 */
export function createRowPlaces(input: {
  rows: Accessor<readonly SessionRow[]>
  /** The index of the first of `rows` in the transcript. */
  start: Accessor<number>
  /** The boundary message ID of each row of the transcript. */
  boundaries: Accessor<readonly (string | undefined)[]>
}) {
  const places = new WeakMap<
    SessionRow,
    { previous: Signal<SessionRow | undefined>; boundary: Signal<string | undefined> }
  >()
  const of = (row: SessionRow) => {
    const found = places.get(row)
    if (found) return found
    const place = {
      previous: createSignal<SessionRow | undefined>(),
      boundary: createSignal<string | undefined>(),
    }
    places.set(row, place)
    return place
  }
  createComputed(() => {
    const rows = input.rows()
    const start = input.start()
    const boundaries = input.boundaries()
    untrack(() =>
      rows.forEach((row, index) => {
        const place = of(row)
        place.previous[1](() => rows[index - 1])
        place.boundary[1](boundaries[start + index])
      }),
    )
  })
  return {
    previous: (row: SessionRow) => of(row).previous[0](),
    boundary: (row: SessionRow) => of(row).boundary[0](),
  }
}
