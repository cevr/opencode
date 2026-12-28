export * as SessionSearchGateText from "./search-gate-text.js"

import { sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../database/database.js"
import { SessionSearchGateSql } from "./search-gate-sql.js"
import { SessionSearchIndex } from "./search-index.js"

/** The texts of a session's title or message on their way through a gate: read, cut, joined and kept. */

type DatabaseService = Database.Interface["db"]

/** The fields of each type of part, in the order the index joins them. */
export const Fields = {
  title: ["text"],
  user: ["text"],
  text: ["text"],
  summary: ["text"],
  tool: ["name", "input", "output"],
  shell: ["input", "output"],
} as const
export type PartType = keyof typeof Fields

export interface Part {
  readonly type: PartType
  /** One text per field of its type. */
  readonly texts: ReadonlyArray<string>
}

export interface Source {
  readonly id: string
  readonly session: string
  readonly column: SessionSearchGateSql.Entry["column"]
  readonly parts: ReadonlyArray<Part>
}

/** Some or all of one field's text, in one class. */
export interface Piece {
  readonly part: number
  readonly field: number
  /** The class's position (see {@link SessionSearchGateSql.classes}). */
  readonly class: number
  readonly text: string
}

/** The stored texts of the sources with these IDs that exist, the ones the index's view reads, whole. */
export const read = Effect.fnUntraced(function* (db: DatabaseService, ids: ReadonlyArray<string>) {
  const found = new Map<string, Source>()
  if (ids.length === 0) return found
  const titles = yield* db
    .all<{
      id: string
      title: string | null
    }>(sql`SELECT id, title FROM session_v2 WHERE id IN (${SessionSearchGateSql.list(ids)})`)
    .pipe(Effect.orDie)
  for (const { id, title } of titles)
    found.set(id, { id, session: id, column: "title", parts: [{ type: "title", texts: [title ?? ""] }] })
  const rest = ids.filter((id) => !found.has(id))
  if (rest.length === 0) return found
  const messages = (yield* db
    .all<{
      id: string
      session: string
      type: string
      data: string
    }>(sql`SELECT id, session_id AS session, type, data FROM session_message WHERE id IN (${SessionSearchGateSql.list(rest)})`)
    .pipe(Effect.orDie)).map((row) => ({ ...row, data: record(parse(row.data)) }))
  const finished = messages.filter((row) => row.type === "assistant" && record(row.data.time).completed != null)
  const stored = new Map<string, Array<Part>>()
  if (finished.length > 0)
    for (const row of yield* db
      .all<{ message: string; type: string; data: string }>(
        sql`SELECT message_id AS message, type, data FROM session_part
          WHERE message_id IN (${SessionSearchGateSql.list(finished.map((row) => row.id))}) AND type IN ('text', 'tool')
          ORDER BY message_id, ordinal`,
      )
      .pipe(Effect.orDie)) {
      const parts = stored.get(row.message) ?? []
      parts.push(...content(row.type, record(parse(row.data))))
      stored.set(row.message, parts)
    }
  const parts = (row: (typeof messages)[number]): Pick<Source, "column" | "parts"> => {
    const { data } = row
    if (row.type === "user") return { column: "user_text", parts: [{ type: "user", texts: [string(data.text)] }] }
    if (row.type === "compaction")
      return {
        column: "summary",
        parts: data.status === "completed" ? [{ type: "summary", texts: [string(data.summary)] }] : [],
      }
    if (row.type === "shell")
      return {
        column: "assistant_text",
        parts: [{ type: "shell", texts: [string(data.command), string(record(data.output).output)] }],
      }
    if (!finished.includes(row)) return { column: "assistant_text", parts: [] }
    const inline = Array.isArray(data.content) ? data.content.map(record) : []
    return {
      column: "assistant_text",
      parts: [...(stored.get(row.id) ?? []), ...inline.flatMap((item) => content(item.type, item))],
    }
  }
  for (const row of messages) found.set(row.id, { id: row.id, session: row.session, ...parts(row) })
  return found
})

const content = (type: unknown, data: Record<string, unknown>): Part[] => {
  if (type === "text") return [{ type, texts: [string(data.text)] }]
  if (type !== "tool") return []
  const state = record(data.state)
  const items =
    (state.status === "completed" || state.status === "error") && Array.isArray(state.content) ? state.content : []
  const output = [
    record(state.error).message,
    ...items.map(record).flatMap((item) => (item.type === "text" ? [item.text] : [])),
  ].filter((item) => typeof item === "string")
  return [{ type, texts: [string(data.name), string(state.input), output.join("\n")] }]
}

/** The pieces of a source that no plugin changed: each field whole, in no class. */
export const whole = (parts: ReadonlyArray<Part>): ReadonlyArray<Piece> =>
  parts.flatMap((part, index) => part.texts.map((text, field) => ({ part: index, field, class: 0, text })))

/**
 * What the index takes of `pieces`: the head of each, up to its field's limit, and up to {@link SessionSearchIndex.MaxText}
 * of a class. No class's share depends on another's text. Cutting what was cut changes nothing.
 */
export const cut = (parts: ReadonlyArray<Pick<Part, "type">>, pieces: ReadonlyArray<Piece>) => {
  const left = new Map<number, number>()
  return pieces.flatMap((piece): Piece[] => {
    const type = parts[piece.part]?.type
    if (type === undefined) return []
    const room = left.get(piece.class) ?? SessionSearchIndex.MaxText
    const text = head(type, piece.field, piece.text).slice(0, Math.max(0, room))
    if (text.trim() === "") return []
    left.set(piece.class, room - text.length - 2)
    return [{ ...piece, text }]
  })
}

const head = (type: PartType, position: number, text: string) => {
  const { ToolInput, ToolOutput, readableHead } = SessionSearchIndex
  const field = (Fields[type] as ReadonlyArray<string>)[position]
  if (field === "output") return readableHead(text, ToolOutput) ?? ""
  if (field === "input") return type === "shell" ? text.slice(0, ToolInput) : (readableHead(text, ToolInput) ?? "")
  return text
}

/** One text of cut pieces, joined as the index's view joins them. */
export const join = (pieces: ReadonlyArray<Piece>) =>
  pieces
    .map((piece, index) => {
      const before = pieces[index - 1]
      return `${before ? (before.part === piece.part ? "\n" : "\n\n") : ""}${piece.text}`
    })
    .join("")

/** Cut pieces as {@link SessionSearchGateSql.Decided} keeps them: one that is a field's whole text only names it. */
export const encode = (parts: ReadonlyArray<Part>, pieces: ReadonlyArray<Piece>) =>
  JSON.stringify(
    pieces.map((piece) => {
      const part = parts[piece.part]
      const same = part !== undefined && head(part.type, piece.field, part.texts[piece.field] ?? "") === piece.text
      const at = [piece.part, piece.field, piece.class]
      return same ? at : [...at, piece.text]
    }),
  )

/** Reads {@link encode}'s pieces again; `parts` are the source's own. */
export const decode = (parts: ReadonlyArray<Part>, encoded: string): ReadonlyArray<Piece> => {
  const items = parse(encoded)
  if (!Array.isArray(items)) return []
  return cut(
    parts,
    items.flatMap((item): Piece[] => {
      if (!Array.isArray(item)) return []
      const [part, field, position, text] = item as ReadonlyArray<unknown>
      if (typeof part !== "number" || typeof field !== "number" || typeof position !== "number") return []
      const piece = typeof text === "string" ? text : parts[part]?.texts[field]
      return piece === undefined ? [] : [{ part, field, class: position, text: piece }]
    }),
  )
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
/** As SQLite's json_extract gives it: a string as it is, nothing for null, else its JSON. */
const string = (value: unknown) => (typeof value === "string" ? value : value == null ? "" : JSON.stringify(value))
