/**
 * The transcript's stretch rule at low verbosity with a plugin's notice rule (the layout's `transcript.activityItem`),
 * shared by the transcript (rows.ts `joinStretches`) and its map (transcript-map.ts `turns`), so the map folds
 * whatever the transcript folds. Each run of work, notices and rows that draw nothing, between two drawn rows that are
 * not work, is one stretch; with work in it, it is one activity line that counts its notices.
 *
 * - `work`: a call, a thought, an instruction load.
 * - `notice`: a notice another program put in the session that the line counts.
 * - `quiet`: a row that draws nothing of its own (a step's footer, a turn's usage, an idle marker, a step that wrote
 *   nothing, a notice without a title).
 * - `end`: anything drawn that is not work (a prompt, answer text, a question, a compaction, a failed step): it ends
 *   the stretch before it and stands alone.
 */
export type StretchRole = "work" | "notice" | "quiet" | "end"

export type Segment<T> =
  | { readonly type: "stretch"; readonly items: readonly T[]; readonly work: boolean }
  | { readonly type: "end"; readonly item: T }

/** `items` cut into stretches and the drawn rows between them, in order. */
export function stretches<T>(items: readonly T[], role: (item: T) => StretchRole): Segment<T>[] {
  const out: Segment<T>[] = []
  let stretch: T[] = []
  let work = false
  const flush = () => {
    if (stretch.length > 0) out.push({ type: "stretch", items: stretch, work })
    stretch = []
    work = false
  }
  for (const item of items) {
    const kind = role(item)
    if (kind === "end") {
      flush()
      out.push({ type: "end", item })
      continue
    }
    stretch.push(item)
    if (kind === "work") work = true
  }
  flush()
  return out
}
