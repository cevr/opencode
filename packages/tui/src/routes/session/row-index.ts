import { groupRefs, type PartRef, type SessionRow } from "./grouping/session"

const partKey = (ref: PartRef) => `${ref.messageID}\n${ref.partID}`

/**
 * What a streamed part asks of the session's rows, answered without walking them: whether its row is there, and where
 * the queued rows at the end start. A delta asks on every token, so its cost must not grow with the transcript.
 *
 * It mirrors the rows: `reset` with every full reduce, `addPart` and `addMessage` with every row placed live.
 * `pending` gives the IDs of the messages that wait in the inbox or still run, whether or not they have a row.
 */
export function createRowIndex(pending: () => readonly string[]) {
  const parts = new Set<string>()
  // Messages with a row of their own; one that joined a group never starts the queue.
  const messages = new Set<string>()
  let queuedCompactions = 0

  return {
    reset(rows: readonly SessionRow[]) {
      parts.clear()
      messages.clear()
      queuedCompactions = 0
      for (const row of rows) {
        if (row.type === "part") parts.add(partKey(row.ref))
        if (row.type === "group") for (const ref of groupRefs(row, true)) parts.add(partKey(ref))
        if (row.type === "message") messages.add(row.messageID)
        if (row.type === "compaction-queued") queuedCompactions++
      }
    },
    hasPart: (ref: PartRef) => parts.has(partKey(ref)),
    addPart: (ref: PartRef) => void parts.add(partKey(ref)),
    addMessage: (messageID: string) => void messages.add(messageID),
    /** The index of the first queued row, else the rows' length. Walks back from the end only while queued rows remain. */
    queuedStart(rows: readonly SessionRow[]) {
      const queued = new Set(pending().filter((id) => messages.has(id)))
      let left = queued.size + queuedCompactions
      let start = rows.length
      for (let index = rows.length - 1; left > 0 && index >= 0; index--) {
        const row = rows[index]!
        if (row.type !== "compaction-queued" && !(row.type === "message" && queued.has(row.messageID))) continue
        start = index
        left--
      }
      return start
    },
  }
}
