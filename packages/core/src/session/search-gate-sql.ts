export * as SessionSearchGateSql from "./search-gate-sql.js"

import { sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import type { Database } from "../database/database.js"

/**
 * The tables of a gated session search index: one whose texts plugins decide (see {@link SessionSearchGate}). SQLite's
 * triggers cannot ask a plugin, so while the index is gated they only drop a changed source's entry and queue it, and
 * the `session_search_source` view reads the texts decided for a source, staged in these tables for the length of one
 * transaction, instead of the stored ones. Whatever writes to the index reads that view, so nothing undecided gets in.
 */

type DatabaseService = Database.Interface["db"]

/** The rules an index was built under, by plugin ID. An index without one is not gated. */
export const Gate = Schema.Struct({
  rules: Schema.Record(Schema.String, Schema.Struct({ version: Schema.String })),
  /** Goes up each time the index starts over, so a decision made before that cannot be written after it. */
  epoch: Schema.Number,
  /** Whether what the index held before it started over is overwritten in the database file. */
  erased: Schema.Boolean,
})
export type Gate = typeof Gate.Type

/** Sources with no entry until a plugin has decided their text. A change queues its source again under a new ID. */
export const Queue = "session_search_queue"
/** The decided text of sources whose text a plugin changed, which their snippets quote. */
export const Decided = "session_search_decided"

const Tables: Record<string, string> = {
  [Queue]: "id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL UNIQUE",
  [Decided]: "source_id TEXT PRIMARY KEY, text TEXT NOT NULL",
  session_search_staged_session: "id TEXT PRIMARY KEY, title TEXT",
  session_search_staged_message:
    "id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL",
  session_search_staged_part:
    "message_id TEXT NOT NULL, ordinal INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (message_id, ordinal)",
}
const ForgetTrigger = "session_search_decided_forget"

export const Objects = [...Object.keys(Tables), ForgetTrigger]

/** The index's own view over the staged texts instead of the stored ones. */
export const view = (source: string) =>
  source
    .replaceAll(/\bsession_v2\b/g, "session_search_staged_session")
    .replaceAll(/\bsession_message\b/g, "session_search_staged_message")
    .replaceAll(/\bsession_part\b/g, "session_search_staged_part")

/**
 * The trigger statements that queue the source with ID `id`, an SQL expression. Not INSERT OR REPLACE: inside a trigger
 * the conflict clause of the statement that fired it wins, and an entry must get a new ID.
 */
export const queue = (id: string) => `DELETE FROM ${Queue} WHERE source_id = ${id};
  INSERT INTO ${Queue} (source_id) VALUES (${id});`

/** Drops the tables of a gated index and, for one to come, creates them again. */
export const reset = Effect.fnUntraced(function* (db: DatabaseService, gated: boolean) {
  for (const [name, columns] of Object.entries(Tables)) {
    yield* db.run(`DROP TABLE IF EXISTS ${name}`)
    if (gated) yield* db.run(`CREATE TABLE ${name} (${columns})`)
  }
})

/** The trigger on the index's document table: a source that loses its entry loses its decided text. */
export const triggers = (gated: boolean): Record<string, string> =>
  gated
    ? {
        [ForgetTrigger]: `AFTER DELETE ON session_search_document BEGIN DELETE FROM ${Decided} WHERE source_id = OLD.source_id; END`,
      }
    : {}

/** Queues a build chunk's sources, whose entries are gone. */
export const queueBatch = Effect.fnUntraced(function* (db: DatabaseService, ids: ReadonlyArray<string>) {
  if (ids.length === 0) return
  yield* db.run(sql`DELETE FROM ${sql.raw(Queue)} WHERE source_id IN (${list(ids)})`)
  yield* db.run(
    sql`INSERT INTO ${sql.raw(Queue)} (source_id) VALUES ${sql.join(
      ids.map((id) => sql`(${id})`),
      sql`, `,
    )}`,
  )
})

export interface Decision {
  /** The queue entry it answers. */
  readonly id: number
  readonly source: string
  readonly session: string
  /** Rows in the shape of the stored ones, holding only decided text. */
  readonly title?: string
  readonly message?: { readonly type: string; readonly data: unknown }
  readonly parts: ReadonlyArray<{ readonly type: string; readonly data: unknown }>
  /** All of the source's text as decided, when that is not what it holds. */
  readonly text?: string
}

/** Puts decided texts where the view reads them, runs `write`, and takes them away again. */
export const staged = Effect.fnUntraced(function* <A, E, R>(
  db: DatabaseService,
  decisions: ReadonlyArray<Decision>,
  write: Effect.Effect<A, E, R>,
) {
  for (const item of decisions) {
    if (item.title !== undefined)
      yield* db.run(sql`INSERT INTO session_search_staged_session (id, title) VALUES (${item.source}, ${item.title})`)
    if (item.message)
      yield* db.run(
        sql`INSERT INTO session_search_staged_message (id, session_id, type, data) VALUES (${item.source}, ${item.session}, ${item.message.type}, ${JSON.stringify(item.message.data)})`,
      )
    for (const [ordinal, part] of item.parts.entries())
      yield* db.run(
        sql`INSERT INTO session_search_staged_part (message_id, ordinal, type, data) VALUES (${item.source}, ${ordinal}, ${part.type}, ${JSON.stringify(part.data)})`,
      )
  }
  const result = yield* write
  yield* db.run("DELETE FROM session_search_staged_part")
  yield* db.run("DELETE FROM session_search_staged_message")
  yield* db.run("DELETE FROM session_search_staged_session")
  for (const item of decisions)
    if (item.text !== undefined)
      yield* db.run(sql`INSERT INTO ${sql.raw(Decided)} (source_id, text) VALUES (${item.source}, ${item.text})`)
  return result
})

export const list = (values: ReadonlyArray<string | number>) =>
  sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )
