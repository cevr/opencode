export * as SessionSearchGateSql from "./search-gate-sql.js"

import { sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { Database } from "../database/database.js"

/**
 * The tables of a gated session search index: one whose texts plugins decide (see {@link SessionSearchGate}). SQLite's
 * triggers cannot ask a plugin, so while the index is gated they only drop a changed source's entry and queue it.
 *
 * Text in a class has a full-text table of that class, under the rowid of its source's document; text in none stays in
 * `session_search`. A search of some classes reads their tables alone, so the word counts and lengths its ranking uses
 * hold nothing of the others, as they would if one table held them all.
 */

type DatabaseService = Database.Interface["db"]

export const Rule = Schema.Struct({ version: Schema.String, classes: Schema.Array(Schema.String) })
export type Rule = typeof Rule.Type

/** The rules an index was built under, by plugin ID. An index without one is not gated. */
export const Gate = Schema.Struct({
  rules: Schema.Record(Schema.String, Rule),
  /** Goes up each time the index starts over, so a decision made before that cannot be written after it. */
  epoch: Schema.Number,
  /** Whether what the index held before it started over is overwritten in the database file. */
  erased: Schema.Boolean,
})
export type Gate = typeof Gate.Type

/** The classes of the index's text, each at the position its table and its stored pieces name it by. 0 is no class. */
export const classes = (gate: Pick<Gate, "rules">): ReadonlyArray<string> =>
  Array.from(new Set(["", ...Object.values(gate.rules).flatMap((rule) => rule.classes)]))

/** The full-text table of the class at `position`. */
export const table = (position: number) => (position === 0 ? "session_search" : `session_search_class_${position}`)
const classTables = (gate: Gate) =>
  classes(gate)
    .slice(1)
    .map((_, index) => table(index + 1))

/** The tables a search reads: all of them, or those of the classes it names. */
export const tables = (gate: Gate | undefined, named: ReadonlyArray<string> | undefined): ReadonlyArray<string> => {
  if (!named) return gate ? classes(gate).map((_, position) => table(position)) : [table(0)]
  if (!gate) return []
  return classes(gate).flatMap((name, position) => (position > 0 && named.includes(name) ? [table(position)] : []))
}

/** Sources with no entry until a plugin has decided their text. A change queues its source again under a new ID. */
export const Queue = "session_search_queue"
/** How plugins decided the sources whose text they changed or gave a class, which their snippets are cut from. */
export const Decided = "session_search_decided"

const Tables: Record<string, string> = {
  [Queue]: "id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL UNIQUE",
  [Decided]: "source_id TEXT PRIMARY KEY, pieces TEXT NOT NULL",
}
const ForgetTrigger = "session_search_decided_forget"

/** Everything in the schema that only a gated index has. */
export const objects = (gate: Gate | undefined) =>
  gate ? [...Object.keys(Tables), ...classTables(gate), ForgetTrigger] : []

/**
 * The trigger statements that queue the source with ID `id`, an SQL expression. Not INSERT OR REPLACE: inside a trigger
 * the conflict clause of the statement that fired it wins, and an entry must get a new ID.
 */
export const queue = (id: string) => `DELETE FROM ${Queue} WHERE source_id = ${id};
  INSERT INTO ${Queue} (source_id) VALUES (${id});`

/** Drops the tables of a gated index and, for one to come, creates them again. `fts` creates a class's table. */
export const reset = Effect.fnUntraced(function* (
  db: DatabaseService,
  gate: Gate | undefined,
  fts: (table: string) => string,
) {
  const old = yield* db.all<{ name: string }>(
    sql`SELECT name FROM sqlite_master WHERE name GLOB 'session_search_class_*' AND sql LIKE 'CREATE VIRTUAL TABLE%'`,
  )
  for (const { name } of old) yield* db.run(`DROP TABLE ${name}`)
  for (const [name, columns] of Object.entries(Tables)) {
    yield* db.run(`DROP TABLE IF EXISTS ${name}`)
    if (gate) yield* db.run(`CREATE TABLE ${name} (${columns})`)
  }
  if (gate) for (const name of classTables(gate)) yield* db.run(fts(name))
})

/** The trigger on the index's document table: a source that loses its entry loses its classes' text and decision too. */
export const triggers = (gate: Gate | undefined): Record<string, string> =>
  gate
    ? {
        [ForgetTrigger]: `AFTER DELETE ON session_search_document BEGIN DELETE FROM ${Decided} WHERE source_id = OLD.source_id; ${classTables(
          gate,
        )
          .map((name) => `DELETE FROM ${name} WHERE rowid = OLD.id; `)
          .join("")}END`,
      }
    : {}

/** Queues a build chunk's sources, whose entries are gone. */
export const queueBatch = Effect.fnUntraced(function* (db: DatabaseService, ids: ReadonlyArray<string>) {
  if (ids.length === 0) return
  yield* db.run(sql`DELETE FROM ${sql.raw(Queue)} WHERE source_id IN (${list(ids)})`)
  yield* db.run(sql`INSERT INTO ${sql.raw(Queue)} (source_id) VALUES ${rows(ids.map((id) => [id]))}`)
})

type Column = "title" | "summary" | "user_text" | "assistant_text"
export interface Entry {
  /** The queue entry it answers. */
  readonly id: number
  readonly source: string
  readonly session: string
  readonly column: Column
  /** The text of each class that has some, by position, folded as the index folds text. */
  readonly texts: ReadonlyMap<number, string>
  /** What {@link Decided} keeps, when the source is not indexed as it is stored. */
  readonly pieces?: string
}

/** Writes the entries of sources that have none, as every queued source does. */
export const insert = Effect.fnUntraced(function* (
  db: DatabaseService,
  layout: "compact" | "text",
  entries: ReadonlyArray<Entry>,
) {
  // The text layout has no document for a source without text, unless a decision has to be kept with it. It holds the
  // text in no class there, and its own trigger indexes that.
  const kept =
    layout === "compact" ? entries : entries.filter((entry) => entry.texts.size > 0 || entry.pieces !== undefined)
  if (kept.length === 0) return
  yield* db.run(
    layout === "compact"
      ? sql`INSERT INTO session_search_document (source_id, session_id) VALUES ${rows(kept.map((entry) => [entry.source, entry.session]))}`
      : sql`INSERT INTO session_search_document (source_id, session_id, ${Columns}) VALUES ${rows(kept.map((entry) => [entry.source, entry.session, ...columns(entry, 0)]))}`,
  )
  const ids = new Map(
    (yield* db.all<{ id: number; source: string }>(
      sql`SELECT id, source_id AS source FROM session_search_document WHERE source_id IN (${list(kept.map((entry) => entry.source))})`,
    )).map((row) => [row.source, row.id]),
  )
  const positions = new Set(kept.flatMap((entry) => Array.from(entry.texts.keys())))
  if (layout === "text") positions.delete(0)
  for (const position of positions)
    yield* db.run(
      sql`INSERT INTO ${sql.raw(table(position))} (rowid, ${Columns}) VALUES ${rows(
        kept.flatMap((entry) =>
          entry.texts.has(position) ? [[ids.get(entry.source) ?? null, ...columns(entry, position)]] : [],
        ),
      )}`,
    )
  const decided = kept.flatMap((entry) => (entry.pieces === undefined ? [] : [[entry.source, entry.pieces]]))
  if (decided.length > 0)
    yield* db.run(sql`INSERT INTO ${sql.raw(Decided)} (source_id, pieces) VALUES ${rows(decided)}`)
})

const Columns = sql.raw("title, summary, user_text, assistant_text")
const columns = (entry: Entry, position: number) =>
  (["title", "summary", "user_text", "assistant_text"] as const).map((column) =>
    column === entry.column ? (entry.texts.get(position) ?? null) : null,
  )

const rows = (values: ReadonlyArray<ReadonlyArray<string | number | null>>) =>
  sql.join(
    values.map(
      (row) =>
        sql`(${sql.join(
          row.map((value) => sql`${value}`),
          sql`, `,
        )})`,
    ),
    sql`, `,
  )

export const list = (values: ReadonlyArray<string | number>) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )
